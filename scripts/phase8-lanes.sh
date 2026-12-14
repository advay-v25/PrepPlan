#!/bin/zsh
# The local regression and release rehearsal (Phases 8 and 9), on a private copy of this checkout against its own loopback stack. Nothing hosted is read or contacted.
#   caffeinate -dims scripts/phase8-lanes.sh <tag> <step>...
# steps: gates release suites deletion measure load prod dev stub turnstile weekend  |  all = everything but weekend
# `weekend` is the proof that needs a student-local Saturday and Sunday (run on a Saturday from 12:00 UTC): the rollover journeys, position-path,
# late-confirm and the rollover database test. Test logs and the summary are copied to docs/evidence/phase8-final/<tag>/ (PHASE=<folder> changes it); traces stay in the work folder.
# Needs postgrest and the gotrue binary used by scripts/local-stack.cjs. Only one run at a time (ports 3150, 4144, 39180).
setopt pipefail
SRC=${0:A:h:h}; TAG=$1; shift; [[ -n $TAG && $# -gt 0 ]] || { echo "usage: $0 <tag> <step>..."; exit 2; }
W=${PHASE8_WORK:-/tmp/claude-501/phase8-$TAG}; C=$W/copy; STACK=$W/stack; O=$W/out; EV=$SRC/docs/evidence/${PHASE:-phase8-final}/$TAG
mkdir -p $W $O $EV
lsof -nP -iTCP:3150 -iTCP:4144 -iTCP:39180 -sTCP:LISTEN >/dev/null && { echo "Ports 3150/4144/39180 are in use: stop the other run first."; exit 1; }

say() { echo "== $1 [$(date -u '+%a %d %b %H:%M:%SZ')]" | tee -a $O/summary.out; }
note() { echo "$*" | tee -a $O/summary.out; }
printf '(version 1)\n(allow default)\n(deny network-outbound)\n(allow network-outbound (remote ip "localhost:*"))\n(allow network-outbound (remote unix-socket))\n' > $W/loopback.sb
lo() { /usr/bin/sandbox-exec -f $W/loopback.sb "$@"; }

rsync -a --delete --exclude '.git' --exclude '.next*' --exclude 'node_modules' --include '.env.example' --exclude '.env*' --exclude 'test-results*' --exclude '.DS_Store' $SRC/ $C/
[[ -d $C/node_modules ]] || cp -cR $SRC/node_modules $C/node_modules
cd $C
[[ -f $STACK/stack.json ]] || node scripts/local-stack.cjs start --dir=$STACK > $O/stack.log 2>&1 || { cat $O/stack.log; exit 1; }
PROXY=http://127.0.0.1:4144
FINGERPRINT=$(node scripts/source-fingerprint.cjs | tail -1)
say "run $TAG, source $FINGERPRINT, steps: $*"
note "clocks: $(node node_modules/tsx/dist/cli.mjs -e "import {saturdayZone,sundayZone,weekdayControlZone} from './scripts/lib/studyDayZone'; console.log('student-local Saturday', saturdayZone(), '| Sunday', sundayZone(), '| Mon-Wed', weekdayControlZone())")"

withstack() { ( set -a; . $STACK/stack.env; set +a; export E2E_BASE_URL=http://localhost:3150; "$@" ); }
run() { local name=$1; shift; "$@" > $O/$name.log 2>&1; note "$name exit $?"; }
wait_app() { for i in $(seq 1 120); do curl -s -o /dev/null http://localhost:3150/login && return 0; /bin/sleep 3; done; note "app did not start"; return 1; }
stop_app() { [[ -e .next-isolated.lock/pid ]] && kill -INT "$(cat .next-isolated.lock/pid)" 2>/dev/null; for i in $(seq 1 30); do [[ -e .next-isolated.lock ]] || break; /bin/sleep 1; done; /bin/sleep 2; }
fault_up() { echo '{"rules":[]}' > $O/faults.json; : > $O/upstream.log
  # local-stack mode: the proxy only ever fronts the stack this run recorded.
  E2E_SUITE=local-stack LOCAL_STACK_DIR=$STACK node scripts/fault-upstream.cjs --port=4144 --faults=$O/faults.json --log=$O/upstream.log > $O/fault.out 2>&1 & FAULT_PID=$!
  /bin/sleep 1; kill -0 $FAULT_PID 2>/dev/null || { note "fault proxy did not start: $(grep -m1 Error $O/fault.out)"; return 1; }
}
fault_down() { [[ -n $FAULT_PID ]] && kill $FAULT_PID 2>/dev/null; FAULT_PID=; /bin/sleep 1; }
# A production-style build with the fault proxy's origin built in: server code inlines the Supabase URL at build time.
build() { local dist=$1; shift; [[ -f $dist/BUILD_ID && -f $dist/.source && "$(cat $dist/.source)" == "$FINGERPRINT" ]] && return 0; 
  # next/font fetches Google Fonts at build time and that fetch sometimes fails, so a build gets three tries.
  local try ok=
  for try in 1 2 3; do rm -rf $dist; node scripts/local-stack-app.cjs build --dir=$STACK --dist=$dist --proxy=$PROXY "$@" > $O/build-${dist#.next-}.log 2>&1 && { ok=1; break; }; note "build $dist attempt $try failed"; /bin/sleep 20; done
  [[ -n $ok ]] || return 1
  echo "$FINGERPRINT" > $dist/.source; note "build $dist exit 0"
}
serve() { local mode=$1 dist=$2 log=$3; shift 3; node scripts/local-stack-app.cjs $mode --dir=$STACK --dist=$dist --proxy=$PROXY "$@" > $log 2>&1 & wait_app; }

# pw <log name> <app log> <spec...>
pw() {
  local name=$1 applog=$2; shift 2
  E2E_SUITE=local-stack LOCAL_STACK=1 LOCAL_STACK_DIR=$STACK E2E_ENV_FILE=$STACK/stack.env E2E_BASE_URL=http://localhost:3150 \
  FAULTS_FILE=$O/faults.json UPSTREAM_LOG=$O/upstream.log SERVER_LOG=$applog E2E_PRIVATE_PROXY_ORIGIN=$PROXY \
  npx playwright test -c playwright.lifecycle.config.ts --output=$W/traces-$name --workers=1 --reporter=list "$@" > $O/$name.log 2>&1
  note "$name exit $?"; grep -E "^\s+✘|^\s+-\s+[0-9]+ \[" $O/$name.log | cut -c1-220 | tee -a $O/summary.out; grep -E "^\s+[0-9]+ (passed|failed|skipped|did not|flaky)" $O/$name.log | tee -a $O/summary.out
  grep -E "^(CLOCK|HOME)\[" $O/$name.log | sort -u > $O/$name.clocks.log
}

DEV_SPECS=(app-audit-paper journey-a linked-rehearsal phase4-student phase5-mock-transition position-path question-bank-adaptive phase3-closeout)
STUB_SPECS=(phase5-workspace phase5-closeout phase6-completion phase6-late-confirm phase6-forecast)

gates() {
  say gates
  run tsc npx tsc --noEmit
  run verify npm run verify
  run routes-audit npm run audit:routes
  run routes-inventory npm run routes:inventory
  for n in saturday-rollover-test current-week-db-test onboarding-buffer-db-test weekly-review-fit-db-test today-planning-fit-db-test scoped-errors-test; do run $n withstack lo npx tsx scripts/$n.ts; done
  run contracts withstack lo npm run contracts:local
  run repair-db withstack lo node scripts/repair-loop-db-test.cjs
  run install withstack lo npm run beta:install:rehearse -- --local-only
  run upgrade withstack lo npm run beta:upgrade:rehearse -- --local-only
  run restore withstack lo npm run beta:restore:rehearse -- --local-only
  for n in weekly-continuity-db-test current-week-consistency-db-test planned-log-db-test phase1-frozen-paper-db-test reminder-cursor-db-test; do run $n withstack lo node scripts/$n.cjs; done
  for n in coach-confirm-db-test coach-turns-db-test coach-integrity-db-test; do run $n lo node scripts/$n.cjs --local; done
  build .next-prod && run secrets withstack node scripts/client-secret-audit.cjs .next-prod/static
  # The launcher test starts its own app against the default stack folder.
  if [[ ! -e /tmp/claude-501/stack/run ]]; then mkdir -p /tmp/claude-501/stack; ln -s $STACK /tmp/claude-501/stack/run; run launcher withstack node scripts/local-stack-app-test.cjs; rm /tmp/claude-501/stack/run
  else note "launcher NOT RUN: /tmp/claude-501/stack/run belongs to someone else"; fi
}

suites() {
  say "suites: production-style app"
  build .next-prod || return
  fault_up && serve start .next-prod $O/app-prod.log || return
  for n in exam-retake-http-test coach-turn-runtime-test reminder-worker-scoped-test mock-recovery-test mock-progress-closeout-test mock-continuity-test class-recovery-http-test classlog-authority-test classlog-feasible-test classlog-obligation-test classlog-closeout-test class-identity-test classlog-plan-test class-recovery-plan-test current-week-state-test; do run $n withstack lo npx tsx scripts/$n.ts; done
  stop_app; fault_down
  say "suites: dev app with an owned fixture bank"
  node scripts/local-stack.cjs bank create --dir=$STACK --out=$O/bank.json > $O/bank.log 2>&1; note "bank create exit $?"
  node scripts/local-stack-app.cjs dev --dir=$STACK --dist=.next-dev > $O/app-dev.log 2>&1 & wait_app || return
  for n in e2e-coach e2e-coach-journey coach-selection-test coach-order-refusal-test coach-gate0-test settings-export-http-test settings-account-http-test settings-setup-version-http-test settings-classes-finished-http-test class-change-http-test plan-impact-service-test account-export-schema-test setup-preview-http-test coach-situation-test coach-phase2-eval eligibility-surfaces-http-test; do run $n withstack lo npx tsx scripts/$n.ts; done
  stop_app
  node scripts/local-stack.cjs bank destroy --dir=$STACK --file=$O/bank.json > $O/bank-destroy.log 2>&1; note "bank destroy exit $? $(tail -1 $O/bank-destroy.log)"
}

deletion() {
  say "deletion outcomes and real session aging (storage stand-in with a fault file; about 12 minutes)"
  echo '{"rules":[]}' > $O/stub-faults.json; : > $O/app-delete.log
  node scripts/storage-stub.cjs --dir=$STACK --port=39180 --faults=$O/stub-faults.json > $O/storage-stub.log 2>&1 & local stub=$!; /bin/sleep 3
  node scripts/local-stack-app.cjs dev --dir=$STACK --dist=.next-dev --proxy=http://127.0.0.1:39180 > $O/app-delete.log 2>&1 & wait_app || return
  for n in settings-delete-combined-http-test account-session-aging-test; do
    ( set -a; . $STACK/stack.env; set +a; export NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:39180 E2E_BASE_URL=http://localhost:3150 STUB_FAULTS=$O/stub-faults.json APP_LOG=$O/app-delete.log; lo npx tsx scripts/$n.ts ) > $O/$n.log 2>&1; note "$n exit $?"
  done
  stop_app; kill $stub 2>/dev/null
}

prod() {
  local skip=" ${DEV_SPECS[*]} ${STUB_SPECS[*]} turnstile-retry " files=()
  for f in tests/e2e/lifecycle/*.spec.ts; do local b=${${f:t}%.spec.ts}; [[ $skip == *" $b "* ]] || files+=($b.spec); done
  say "browser: production-style lane (${#files} files)"
  build .next-prod || return; fault_up && serve start .next-prod $O/app-prod.log || return
  pw browser-prod $O/app-prod.log $files; stop_app; fault_down
}
dev() {
  say "browser: dev lane (each spec makes and removes its own fixture bank)"
  fault_up && serve dev .next-dev $O/app-dev.log || return
  pw browser-dev $O/app-dev.log ${^DEV_SPECS}.spec; stop_app; fault_down
}
stub() {
  say "browser: provider-stub lane"
  build .next-stub --provider-stub || return; fault_up && serve start .next-stub $O/app-stub.log --provider-stub || return
  pw browser-stub $O/app-stub.log ${^STUB_SPECS}.spec; stop_app; fault_down
}
turnstile() {
  say "browser: CAPTCHA fixture lane"
  build .next-ts --turnstile-fixture || return; fault_up && serve start .next-ts $O/app-ts.log --turnstile-fixture || return
  E2E_TURNSTILE_FIXTURE=1 pw browser-turnstile $O/app-ts.log turnstile-retry.spec; stop_app; fault_down
}
measure() {
  say "read-path measurement on the production-style build"
  build .next-prod || return; fault_up && TRACE_READS=1 serve start .next-prod $O/app-measure.log || return
  run rollover-measure withstack env E2E_READ_TRACE=$O/app-measure.log npx tsx scripts/rollover-measure.ts; grep -vE '^\{' $O/rollover-measure.log | tee -a $O/summary.out
  stop_app; fault_down
  # The standing budgets (fresh Home 69 reads, history Calendar 90) with the existing persona baseline.
  fault_up && TRACE_READS=1 serve start .next-prod $O/app-baseline.log || return
  run baseline-measure withstack env E2E_SUITE=local-stack E2E_ENV_FILE=$STACK/stack.env E2E_READ_TRACE=$O/app-baseline.log npx tsx scripts/baseline-measure.ts; grep -vE '^\{"t"' $O/baseline-measure.log | tail -40 | tee -a $O/summary.out
  stop_app; fault_down
}
load() {
  say "bounded local load on the production-style app"
  build .next-prod || return; fault_up && serve start .next-prod $O/app-load.log || return
  run beta-load withstack npx tsx scripts/beta-load.ts; grep -vE '^\{' $O/beta-load.log | tee -a $O/summary.out
  stop_app; fault_down
}
release() {
  say "release rehearsals: eligibility, ownership, readiness, admission, upgrade, restore and use"
  for n in content-eligibility-db-test; do run $n withstack node scripts/$n.cjs; done
  run content-inventory-db-test lo node scripts/content-inventory-db-test.cjs
  for n in ownership-db-test readiness-test; do run $n withstack npx tsx scripts/$n.ts; done
  run admission lo node scripts/beta/admission-test.cjs
  run release-upgrade lo node scripts/beta/release-upgrade-rehearsal.cjs
  run restore-flow lo npx tsx scripts/beta/restore-flow-rehearsal.ts $W/restore
  run paper-score lo node scripts/paper-score-db-test.cjs --local
  run clean-install-check npm ci --dry-run
}
weekend() {
  say "weekend proof: student-local Saturday and Sunday"
  note "$(node node_modules/tsx/dist/cli.mjs -e "import {saturdayZone,sundayZone} from './scripts/lib/studyDayZone'; if (!saturdayZone() || !sundayZone()) console.log('WARNING: no student-local Saturday AND Sunday right now; cases for the missing day will be skipped and are NOT proven')")"
  run saturday-rollover-test withstack lo npx tsx scripts/saturday-rollover-test.ts
  build .next-prod || return; fault_up && serve start .next-prod $O/app-prod.log || return
  SHOTS_DIR=$EV/shots pw weekend-rollover $O/app-prod.log phase8-saturday-rollover.spec phase8-journeys.spec; stop_app; fault_down
  fault_up && serve dev .next-dev $O/app-dev.log || return
  pw weekend-position-path $O/app-dev.log position-path.spec; stop_app; fault_down
  build .next-stub --provider-stub || return; fault_up && serve start .next-stub $O/app-stub.log --provider-stub || return
  pw weekend-late-confirm $O/app-stub.log phase6-late-confirm.spec; stop_app; fault_down
}

for step in "$@"; do
  if [[ $step == all ]]; then gates; release; suites; deletion; measure; load; prod; dev; stub; turnstile; else $step; fi
done
stop_app; fault_down
# What the app itself wrote while all of the above ran: no address, session token, sign-in hash or key may appear. (Next's own dev-server request
# lines print query strings; the counts are reported per pattern so any hit can be read.)
if ls $O/app-*.log >/dev/null 2>&1; then
  note "log audit over $(ls $O/app-*.log | wc -l | tr -d ' ') app logs, $(cat $O/app-*.log | wc -l | tr -d ' ') lines: email addresses $(grep -ohE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' $O/app-*.log | grep -vcE '@(types|next|supabase)/' ) | JWTs $(grep -ohE 'eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{8,}' $O/app-*.log | wc -l | tr -d ' ') | sign-in hashes $(grep -ohE 'token_hash=[A-Za-z0-9_-]{16,}' $O/app-*.log | wc -l | tr -d ' ') | stack service key $(grep -cF "$(grep '^SUPABASE_SERVICE_ROLE_KEY=' $STACK/stack.env | cut -d= -f2-)" $O/app-*.log | awk -F: '{n+=$2} END {print n+0}')"
fi
say "end, source $(node scripts/source-fingerprint.cjs | tail -1), listeners $(lsof -nP -iTCP:3150 -iTCP:4144 -iTCP:39180 -sTCP:LISTEN | wc -l | tr -d ' ')"
node scripts/local-stack.cjs stop --purge --dir=$STACK > $O/stack-stop.log 2>&1; note "stack $(tail -1 $O/stack-stop.log)"
# Durable evidence: the summary and the test logs (not the app logs).
cp $O/summary.out $EV/; for f in $O/*.log; do [[ ${f:t} == app-* || ${f:t} == build-* || ${f:t} == upstream.log ]] || cp $f $EV/; done
