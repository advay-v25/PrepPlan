/**
 * The upgrade this release performs, on a throwaway local Postgres: the schema as production reported it (every migration through 20270215, applied by
 * the real checksum runner), data of the kind it may hold (a question approved by an automated reviewer account), then the pending files.
 *   node scripts/beta/release-upgrade-rehearsal.cjs
 */
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const { Client } = require('pg')
const pg = require('./local-pg.cjs'), { installBaseline } = require('./install.cjs')
const { configuration, readMigrations, migrate } = require('../lib/migrations.cjs')
const { runInventory } = require('../lib/contentInventory.cjs')
const root = path.resolve(__dirname, '../..'), PORT = 54337, DB = 'release_upgrade', PREVIOUS = '20270215_repair_accept_time_check'

async function main() {
  const dir = pg.tmp(); let n = 0
  const ok = (name, v, d = '') => { assert.ok(v, `${name} ${d}`); n++; console.log(`  ✓ ${name}`) }
  try {
    pg.start(dir, PORT); pg.run('createdb', ['-h', '127.0.0.1', '-p', String(PORT), '-U', 'postgres', DB])
    const c = new Client({ host: '127.0.0.1', port: PORT, user: 'postgres', database: DB }); await c.connect()
    const one = async (sql, p) => Object.values((await c.query(sql, p)).rows[0] ?? { v: null })[0]
    await c.query(fs.readFileSync(path.join(root, 'supabase/baseline/local-supabase-stub.sql'), 'utf8')); await installBaseline(c)
    const env = { MIGRATION_DATABASE_URL: `postgresql://postgres@127.0.0.1:${PORT}/${DB}`, MIGRATION_EXPECTED_DATABASE: DB }
    const cfg = configuration(['--env=local', '--apply', `--confirm-target=local:${DB}`], env)
    const all = readMigrations(path.join(root, 'supabase', 'migrations'))
    const previous = all.filter(f => f.version <= PREVIOUS)
    await migrate(new Client(cfg.connection), previous, cfg)
    ok(`the previous release is installed: ${previous.length} files, newest ${PREVIOUS}`, previous.length === 164 && (await one('select max(version) from public.schema_migrations')) === PREVIOUS, String(previous.length))

    // What an automated loader left behind: a reviewer account of its own, an item marked reviewed and its recorded approval.
    const bot = await one("insert into auth.users (id, email, email_confirmed_at) values (gen_random_uuid(), 'preview-bank-reviewer@example.invalid', now()) returning id")
    await c.query("insert into public.profiles (id) values ($1) on conflict (id) do nothing", [bot])
    await c.query("insert into public.user_roles (user_id, role) values ($1, 'diagnostic_reviewer')", [bot])
    const reading = await one('select id from public.curriculum_readings order by id limit 1')
    await c.query('begin'); await c.query("select set_config('app.review_command','on',true)")
    await c.query("insert into public.assessment_items (id, lm_id, learning_objective, verification_intent, difficulty, stem, options, per_option_feedback, provenance, review_status, key_index, item_version, reviewed_at) values ('upgrade-preview-1',$1,'x','x',1,'An item a loader approved, kept through the upgrade as history.','[\"A\",\"B\",\"C\"]','{}','reference-2027-preview','reviewed',0,1,now())", [reading])
    await c.query("insert into public.item_review_decisions (item_id, item_version, decision, reviewer_id, note) values ('upgrade-preview-1',1,'approve',$1,'loaded for preview')", [bot])
    await c.query('commit')
    ok('before: that question IS offered to students', (await one("select count(*)::int from public.student_eligible_items where id = 'upgrade-preview-1'")) === 1)
    const pre = await runInventory(c)
    ok('the read-only inventory runs on the previous schema and shows that question in the preview cohort and eligible', Number(pre['5 preview cohort']?.[0]?.questions) === 1 && Number(pre['2 eligible now']?.find(r => r.pool === 'routine')?.eligible) === 1, JSON.stringify(pre))
    const history = async () => JSON.stringify((await c.query("select (select count(*) from public.assessment_items) i, (select count(*) from public.item_review_decisions) d, (select count(*) from public.user_roles) r, (select count(*) from public.profiles) p")).rows[0])
    const before = await history()
    const ledger = async () => (await c.query('select version, checksum from public.schema_migrations order by version')).rows
    const applied = await ledger()

    const dry = await migrate(new Client(cfg.connection), all, { ...cfg, apply: false })
    ok(`dry run lists exactly the pending files: ${dry.pending.join(', ')}`, dry.pending.join() === all.filter(f => f.version > PREVIOUS).map(f => f.version).join() && dry.pending.length === 4, dry.pending.join())
    ok('a dry run changes nothing', (await ledger()).length === applied.length)
    await migrate(new Client(cfg.connection), all, cfg)
    ok('applied: nothing is pending', (await migrate(new Client(cfg.connection), all, { ...cfg, apply: false })).pending.length === 0)
    const now = await ledger()
    ok('earlier ledger checksums are unchanged', applied.every(a => now.some(x => x.version === a.version && x.checksum === a.checksum)) && now.length === all.length)
    ok('no history row was added, removed or relabelled', (await history()) === before && (await one("select review_status from public.assessment_items where id = 'upgrade-preview-1'")) === 'reviewed')
    ok('after: the loader-approved question is offered to nobody', (await one("select count(*)::int from public.student_eligible_items")) === 0 && (await one("select count(*)::int from public.rehearsal_eligible_items")) === 0)
    const post = await runInventory(c)
    ok('the inventory after the upgrade: cohort unchanged, both pools zero', Number(post['5 preview cohort']?.[0]?.questions) === 1 && post['2 eligible now']?.every(r => Number(r.eligible) === 0), JSON.stringify(post))
    ok('the API roles cannot write approvals or the reviewer register', (await one("select not (has_table_privilege('service_role','public.item_review_decisions','insert') or has_table_privilege('service_role','public.content_reviewers','insert') or has_table_privilege('authenticated','public.content_reviewers','insert') or has_table_privilege('service_role','public.content_rights','insert'))")) === true)
    ok('the previous application keeps working on the new schema: its reads of the two views still answer', (await c.query('set role service_role; select id, lm_id, item_version from public.student_eligible_items limit 1')) && (await c.query('select id from public.rehearsal_eligible_items limit 1; reset role')) !== null)
    await c.end(); console.log(`\n${n} checks passed (nothing persisted)`)
  } finally { pg.stop(dir); fs.rmSync(dir, { recursive: true, force: true }) }
}
main().catch(e => { console.error('FAILED:', e.message); process.exit(1) })
