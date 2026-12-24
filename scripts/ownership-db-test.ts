/**
 * Student ownership at the database, as the public API sees it, on the isolated local stack: row security on every table, no write or student read
 * that is not tied to the caller, and a second signed-in student (and a signed-out caller) getting nothing of a first student's real rows.
 *   (set -a; . <stack dir>/stack.env; set +a; npx tsx scripts/ownership-db-test.ts)
 */
import { createClient } from '@supabase/supabase-js'
import { createRequire } from 'node:module'
import { saturdayStudent } from './lib/saturdayStudent'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || process.env.SUPABASE_DB_HOST !== '127.0.0.1') throw new Error('Local stack only: source its stack.env.')
const { Client } = createRequire(import.meta.url)('pg')
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const CALLER = /auth\.uid|is_item_reviewer|diagnostic_reviewer/

async function main() {
  const db = new Client({ host: '127.0.0.1', port: Number(process.env.SUPABASE_DB_PORT), user: process.env.SUPABASE_DB_USER || 'postgres', password: process.env.SUPABASE_DB_PASSWORD, database: 'postgres' })
  await db.connect()
  const owned: string[] = []
  try {
    const tables = (await db.query("select c.relname t, c.relrowsecurity rls, has_table_privilege('authenticated', c.oid, 'select') readable, exists(select 1 from information_schema.columns k where k.table_schema='public' and k.table_name=c.relname and k.column_name='user_id') student from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' order by 1")).rows as { t: string; rls: boolean; readable: boolean; student: boolean }[]
    const policies = (await db.query("select tablename t, cmd, roles::text r, coalesce(qual,'') || coalesce(with_check,'') rule from pg_policies where schemaname='public'")).rows as { t: string; cmd: string; r: string; rule: string }[]
    check(`row security is on for all ${tables.length} tables`, tables.every(x => x.rls), tables.filter(x => !x.rls).map(x => x.t).join(' '))
    const openWrite = policies.filter(p => p.cmd !== 'SELECT' && /anon|public|authenticated/.test(p.r) && !CALLER.test(p.rule))
    check('no write policy lets a caller write rows that are not theirs', openWrite.length === 0, openWrite.map(p => `${p.t}:${p.cmd}`).join(' '))
    const students = tables.filter(x => x.student)
    const looseRead = policies.filter(p => students.some(s => s.t === p.t) && /public|authenticated/.test(p.r) && !CALLER.test(p.rule))
    check(`every policy on the ${students.length} tables holding student rows is tied to the caller`, looseRead.length === 0, looseRead.map(p => p.t).join(' '))

    console.log('\nA second student and a signed-out caller against a first student\'s real week')
    const a = await saturdayStudent(admin, { prefix: 'own-a', owned })
    const b = await saturdayStudent(admin, { prefix: 'own-b', owned })
    const anon = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const readable = students.filter(x => x.readable)
    const withRows: string[] = [], leaked: string[] = []
    for (const { t } of readable) {
      const mine = (await db.query(`select count(*)::int n from public.${t} where user_id = $1`, [a.id])).rows[0].n as number
      if (mine) withRows.push(t)
      for (const who of [b.me, anon]) {
        const r = await who.from(t).select('user_id').eq('user_id', a.id).limit(1)
        if (r.data?.length) leaked.push(t)
      }
    }
    check(`neither can read them (${readable.length} readable tables, ${withRows.length} of them holding the first student's rows)`, leaked.length === 0 && withRows.length >= 5, `leaked: ${leaked.join(' ') || 'none'}; with rows: ${withRows.join(' ')}`)
    check('the owner reads their own', ((await a.me.from('plan_blocks').select('id').eq('user_id', a.id)).data?.length ?? 0) > 0)
    const snapshot = async () => JSON.stringify((await db.query('select (select count(*) from public.plan_blocks where user_id=$1) b, (select json_agg(row(execution, revision) order by id) from public.plan_blocks where user_id=$1) s, (select count(*) from public.planning_cycles where user_id=$1) c', [a.id])).rows[0])
    const before = await snapshot()
    await b.me.from('plan_blocks').update({ execution: 'completed' }).eq('user_id', a.id)
    await b.me.from('plan_blocks').delete().eq('user_id', a.id)
    await b.me.from('planning_cycles').delete().eq('user_id', a.id)
    await anon.from('plan_blocks').delete().eq('user_id', a.id)
    check('update and delete attempts change nothing', (await snapshot()) === before)
    const taskId = (await db.query('select id from public.plan_blocks where user_id=$1 limit 1', [a.id])).rows[0].id as string
    const rpc = await b.me.rpc('accept_weekly_transition', { p_draft_id: (await a.preview(() => ({ happened: 'completed' })) as { draftId: string }).draftId })
    check('the second student cannot accept the first student\'s weekly draft', !!rpc.error || (rpc.data as { ok?: boolean } | null)?.ok !== true, JSON.stringify(rpc.data))
    check('...and the week is still as it was', (await snapshot()) === before, taskId)
  } finally {
    for (const id of owned) await admin.auth.admin.deleteUser(id)
    await db.end()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
