/**
 * Public liveness and protected readiness, calling the route itself against the isolated local stack.
 *   (set -a; . <stack dir>/stack.env; set +a; npx tsx scripts/readiness-test.ts)
 */
import { GET } from '../src/app/api/health/route'

if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin)) throw new Error('Local stack only: source its stack.env.')
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const call = async (query = '', secret?: string) => {
  const r = await GET(new Request(`http://localhost/api/health${query}`, { headers: secret ? { authorization: `Bearer ${secret}` } : {} }))
  return { status: r.status, body: await r.json() as Record<string, any> }
}
const SECRET = 'readiness-test-secret'

async function main() {
  Object.assign(process.env, { HEALTHCHECK_SECRET: SECRET, RELEASE_REVISION: 'test-rev' })
  delete process.env.EXPECTED_SCHEMA_VERSION; delete process.env.EXPECTED_ADMISSION
  const live = await call()
  check('public liveness answers ok and nothing else', live.status === 200 && JSON.stringify(live.body) === '{"ok":true}', JSON.stringify(live.body))
  check('readiness without the secret is refused and says nothing', (await call('?ready=1')).status === 401 && Object.keys((await call('?ready=1', 'wrong')).body).sort().join() === 'error,ok')
  const base = await call('?ready=1', SECRET)
  check('readiness reports target, revision, schema, admission and capabilities', base.status === 200 && base.body.revision === 'test-rev' && !!base.body.databaseOrigin && !!base.body.schemaVersion && !!base.body.admission && typeof base.body.config?.servableQuestions === 'number', JSON.stringify(base.body))
  check('no question is servable on a database where nobody is authorised', base.body.config?.servableQuestions === 0, String(base.body.config?.servableQuestions))
  check('it carries no secret, address or key', !/readiness-test-secret|eyJ[A-Za-z0-9_-]{20}|@/.test(JSON.stringify(base.body)))
  process.env.EXPECTED_ADMISSION = 'invite_only'
  const open = await call('?ready=1', SECRET)
  check('a release that expects invite-only is NOT ready while admission is open', base.body.admission === 'invite_only' || (open.status === 503 && open.body.ok === false && open.body.admissionCheck === 'mismatch'), JSON.stringify(open.body))
  process.env.EXPECTED_ADMISSION = String(base.body.admission); process.env.EXPECTED_SCHEMA_VERSION = '19000101_never'
  const behind = await call('?ready=1', SECRET)
  check('a schema other than the expected one is not ready', behind.status === 503 && behind.body.schema === 'mismatch', JSON.stringify(behind.body))
  process.env.EXPECTED_SCHEMA_VERSION = String(base.body.schemaVersion)
  const good = await call('?ready=1', SECRET)
  check('with the expected schema and admission it is ready', good.status === 200 && good.body.ok === true, JSON.stringify(good.body))
  // The reminder switch: without CRON_SECRET the worker refuses every caller, so nothing is scheduled or sent.
  delete process.env.CRON_SECRET
  const { POST } = await import('../src/app/api/reminders/run/route')
  const off = await Promise.all([undefined, '', 'anything'].map(async secret => (await POST(new Request('http://localhost/api/reminders/run', { method: 'POST', headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` } }))).status))
  check('with CRON_SECRET unset the reminder worker is off for every caller', off.every(status => status === 401), off.join())
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
