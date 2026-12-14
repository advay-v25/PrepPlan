/**
 * Restore, then USE it: a student with an accepted week on one local stack is dumped, restored into a second, separately started stack, and signs in
 * there with the same password, reads their own plan and closes the week. Both stacks are created and purged by this script. Loopback only.
 *   npx tsx scripts/beta/restore-flow-rehearsal.ts <work folder>
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parse } from 'dotenv'

const require_ = createRequire(import.meta.url)
const pg = require_('./local-pg.cjs') as { BIN: string }
const { Client } = require_('pg')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = path.resolve(process.argv[2] ?? '')
if (!process.argv[2]) throw new Error('Give a work folder.')
const stack = (cmd: string, dir: string, ...more: string[]) => execFileSync(process.execPath, ['scripts/local-stack.cjs', cmd, `--dir=${dir}`, ...more], { cwd: root, encoding: 'utf8' })
const envOf = (dir: string) => parse(fs.readFileSync(path.join(dir, 'stack.env')))
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
/** Run one step in a child so each stack gets its own environment from the start. */
const child = (dir: string, code: string) => {
  const r = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', '-e', code], { cwd: root, encoding: 'utf8', env: { ...process.env, ...envOf(dir) } })
  const line = r.stdout.split('\n').find(l => l.startsWith('RESULT '))
  if (!line) throw new Error(`step failed: ${(r.stderr || r.stdout).slice(-800)}`)
  return JSON.parse(line.slice(7))
}
const connect = (dir: string) => { const e = envOf(dir); return new Client({ host: '127.0.0.1', port: Number(e.SUPABASE_DB_PORT), user: e.SUPABASE_DB_USER || 'postgres', password: e.SUPABASE_DB_PASSWORD, database: 'postgres' }) }
const COUNTS = "select (select count(*) from auth.users) users, (select count(*) from public.profiles) profiles, (select count(*) from public.planning_cycles) cycles, (select count(*) from public.plan_blocks) blocks, (select count(*) from public.task_events) events, (select count(*) from public.schema_migrations) ledger, (select md5(string_agg(version||checksum, ',' order by version)) from public.schema_migrations) ledger_hash, (select count(*) from pg_policies where schemaname='public') policies, (select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and not c.relrowsecurity) without_rls"

async function main() {
  const a = path.join(work, 'source'), b = path.join(work, 'restored'), dump = path.join(work, 'backup.dump')
  fs.mkdirSync(work, { recursive: true })
  try {
    stack('start', a); stack('start', b)
    const made = child(a, `import { createClient } from '@supabase/supabase-js'; import { saturdayStudent } from './scripts/lib/saturdayStudent'
      ;(async () => { const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
      const s = await saturdayStudent(admin, { prefix: 'restore', owned: [] }); console.log('RESULT ' + JSON.stringify({ id: s.id, email: s.email, password: s.password, at: s.at.toISOString() })) })()`)
    const source = connect(a); await source.connect()
    const before = (await source.query(COUNTS)).rows[0]; await source.end()
    const ea = envOf(a), eb = envOf(b)
    execFileSync(path.join(pg.BIN, 'pg_dump'), ['-h', '127.0.0.1', '-p', ea.SUPABASE_DB_PORT, '-U', 'postgres', '-d', 'postgres', '-Fc', '-n', 'public', '-n', 'auth', '-f', dump], { env: { ...process.env, PGPASSWORD: ea.SUPABASE_DB_PASSWORD } })
    check('a custom-format backup of the application and sign-in schemas was written', fs.statSync(dump).size > 10_000, String(fs.statSync(dump).size))
    // A restore goes into an empty database: the second instance's own copies of the two schemas are removed first.
    const empty = connect(b); await empty.connect(); await empty.query('drop schema auth cascade; drop schema public cascade'); await empty.end()
    const restored = spawnSync(path.join(pg.BIN, 'pg_restore'), ['-h', '127.0.0.1', '-p', eb.SUPABASE_DB_PORT, '-U', 'postgres', '-d', 'postgres', '--single-transaction', dump], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: eb.SUPABASE_DB_PASSWORD } })
    check('restored into the separate instance in one transaction, with no error', restored.status === 0, restored.stderr.slice(0, 600))
    const target = connect(b); await target.connect()
    await target.query("notify pgrst, 'reload schema'")
    const after = (await target.query(COUNTS)).rows[0]; await target.end()
    check('records, ledger checksums, policies and row security are identical', JSON.stringify(after) === JSON.stringify(before), `${JSON.stringify(before)} vs ${JSON.stringify(after)}`)
    await new Promise(r => setTimeout(r, 3000))
    const used = child(b, `import { createClient } from '@supabase/supabase-js'
      ;(async () => { const url = process.env.NEXT_PUBLIC_SUPABASE_URL!; const me = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
      const sign = await me.auth.signInWithPassword({ email: ${JSON.stringify(made.email)}, password: ${JSON.stringify(made.password)} })
      const mine = await me.from('plan_blocks').select('id').eq('user_id', ${JSON.stringify(made.id)})
      const review = await import('./src/lib/planning/weeklyReview/service'); const at = new Date(${JSON.stringify(made.at)})
      const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
      await admin.from('mock_outcomes').select('id').limit(1).throwOnError()
      const state: any = await review.getWeeklyReviewState(${JSON.stringify(made.id)}, at)
      const p: any = await review.previewWeeklyTransition(${JSON.stringify(made.id)}, { cycleId: state.cycle.id, choices: Object.fromEntries(state.dueTasks.map((t: any) => [t.id, { happened: 'completed' }])), acknowledgeNoPaper: true }, at)
      const saved: any = p.ok ? await review.acceptWeeklyTransition(me, p.draftId) : p
      console.log('RESULT ' + JSON.stringify({ signedIn: !sign.error, own: mine.data?.length ?? 0, preview: p.ok ? p.next.week.startDate : p.message, saved: saved.ok === true })) })()`)
    check('the student signs in on the restored instance with the same password', used.signedIn === true)
    check('and reads their own plan through the public API', used.own > 0, String(used.own))
    check('and closes the week there: preview and save succeed', used.saved === true, JSON.stringify(used))
  } finally {
    for (const dir of [a, b]) try { stack('stop', dir, '--purge') } catch {}
    fs.rmSync(dump, { force: true })
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e.message); process.exit(1) })
