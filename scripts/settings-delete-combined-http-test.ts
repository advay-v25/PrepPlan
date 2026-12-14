/**
 * COMBINED deletion failure on ordinary throwaway students, real server + Storage + Auth + Postgres (fast: a fresh sign-in is inside the recent window).
 * Owned files (nested, more than one page) are removed, then a REAL database failure in the Auth cascade (temporary trigger) makes deletion fail:
 * the response must say the outcome is unconfirmed AND that files were already removed; retry then finishes; another student's object stays.
 * Then, with the stand-in's fault file (STUB_FAULTS) and the app log (APP_LOG): failures before deletion, a gateway error and a lost answer after a
 * real deletion, each followed by a retry, and what the server log recorded.
 *   E2E_BASE_URL=http://localhost:3141 npx tsx scripts/settings-delete-combined-http-test.ts
 */
import { createClient } from '@supabase/supabase-js'
import * as dotenv from 'dotenv'; dotenv.config({ path: '.env.local', quiet: true } as any)
import { createRequire } from 'node:module'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createStudent, preflightServer, makeCheck } from './lib/e2eSession'
const { connect } = createRequire(path.join(process.cwd(), 'package.json'))('./scripts/db.cjs')
const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const { check, finish } = makeCheck()
const owned: string[] = [], bucket = `settings-comb-${Date.now().toString(36)}`
const up = (p: string) => admin.storage.from(bucket).upload(p, new Blob(['x']))
const listAll = async (dir: string): Promise<string[]> => { const out: string[] = []; for (let o = 0; ; o += 100) { const r = await admin.storage.from(bucket).list(dir, { limit: 100, offset: o }); for (const x of r.data ?? []) { if (x.id) out.push(`${dir}/${x.name}`); else out.push(...await listAll(`${dir}/${x.name}`)) } if ((r.data ?? []).length < 100) return out } }

;(async () => {
  await preflightServer()
  const pg = connect(); await pg.connect(); let trigger = false
  try {
    const S = await createStudent(admin, 'dc', { onboard: true, register: id => owned.push(id) })
    const T = await createStudent(admin, 'dd', { onboard: true, register: id => owned.push(id) })
    await admin.from('reminder_prefs').upsert({ user_id: S.id, assessment_reminders: true })
    const bk = await admin.storage.createBucket(bucket, { public: false }); if (bk.error) throw new Error(bk.error.message)
    const mine = [`${S.id}/a.txt`, `${S.id}/docs/b.txt`, `${S.id}/docs/deep/c.txt`, ...Array.from({ length: 105 }, (_, i) => `${S.id}/bulk/f${String(i).padStart(3, '0')}.txt`)]
    for (let i = 0; i < mine.length; i += 20) await Promise.all(mine.slice(i, i + 20).map(up))
    await up(`${T.id}/keep.txt`)
    check('setup: nested files over more than one page exist under the student\'s prefix', (await listAll(S.id)).length === mine.length)
    const hash = createHash('sha256').update(S.id).digest('hex')

    await pg.query(`create or replace function public.settings_comb_block() returns trigger language plpgsql as $f$ begin if old.user_id = '${S.id}'::uuid then raise exception 'settings combined test: blocked'; end if; return old; end $f$`)
    await pg.query('create trigger settings_comb_block before delete on public.reminder_prefs for each row execute function public.settings_comb_block()'); trigger = true
    const failed = await S.s.post('/api/account/delete', { confirmEmail: S.email })
    // The auth provider answered with a server error AND the account can still be read: that is proof the deletion did not happen.
    check('files removed, then a real Auth/cascade failure with the account read back: 500 DELETE_FAILED with the count of files already removed', failed.status === 500 && failed.body.code === 'DELETE_FAILED' && failed.body.accountDeleted === false && failed.body.filesRemoved === mine.length, JSON.stringify(failed.body))
    check('the message says the account was not deleted and that removed files stay removed (no deleted claim)', failed.body.error.startsWith('Your account wasn’t deleted. You can try again.') && /already removed/.test(failed.body.error) && !/has been deleted|couldn’t confirm/i.test(failed.body.error), failed.body.error)
    check('the account and its rows are intact; the files are really gone', !!(await admin.auth.admin.getUserById(S.id)).data.user && ((await admin.from('plan_blocks').select('id', { count: 'exact', head: true }).eq('user_id', S.id)).count ?? 0) > 0 && (await listAll(S.id)).length === 0)
    await pg.query('drop trigger settings_comb_block on public.reminder_prefs'); trigger = false
    const retry = await S.s.post('/api/account/delete', { confirmEmail: S.email })
    check('retry (nothing left to clean) deletes the account', retry.status === 200 && retry.body.success === true && !(await admin.auth.admin.getUserById(S.id)).data.user, JSON.stringify(retry.body))
    const audit = (await admin.from('account_deletions').select('outcome').eq('user_hash', hash)).data ?? []
    check('the audit records the confirmed failure and then the deletion, once each', audit.map(a => a.outcome).sort().join() === 'deleted,failed', audit.map(a => a.outcome).join())
    check("the other student's object and account are untouched", (await listAll(T.id)).length === 1 && !!(await admin.auth.admin.getUserById(T.id)).data.user)
    owned.splice(owned.indexOf(S.id), 1)

    const faults = process.env.STUB_FAULTS!, appLog = process.env.APP_LOG!
    if (!faults || !appLog) throw new Error('STUB_FAULTS and APP_LOG are required')
    const fault = (...rules: object[]) => writeFileSync(faults, JSON.stringify({ rules }))
    const exists = async (id: string) => !!(await admin.auth.admin.getUserById(id)).data.user
    const logged = () => readFileSync(appLog, 'utf8').split('\n').filter(l => /"event":"deletion_/.test(l)).map(l => JSON.parse(l.slice(l.indexOf('{'))) as { event: string; reason: string })
    const student = async (tag: string) => createStudent(admin, tag, { onboard: true, register: id => owned.push(id) })
    const attempt = async (s: { s: { post: (p: string, b: unknown) => Promise<{ status: number; body: any }> }; email: string }) => { const before = logged().length, r = await s.s.post('/api/account/delete', { confirmEmail: s.email }); await new Promise(x => setTimeout(x, 300)); return { ...r, log: logged().slice(before) } }

    console.log('\nFailure before deletion')
    const U = await student('de'), uPath = '/auth/v1/admin/users/' + U.id
    fault({ match: '/storage/v1/bucket', method: 'GET', status: 500 })
    const noFiles = await attempt(U)
    check('storage unreadable: "wasn’t deleted", account intact, logged as a confirmed failure', noFiles.status === 500 && noFiles.body.code === 'CLEANUP_INCOMPLETE' && noFiles.body.error.startsWith('Your account wasn’t deleted. You can try again.') && await exists(U.id) && noFiles.log.map(l => l.event + ':' + l.reason).join() === 'deletion_confirmed_failed:files', JSON.stringify([noFiles.body, noFiles.log]))
    fault({ match: uPath, method: 'DELETE', status: 422 })
    const refused = await attempt(U)
    check('the provider refuses: "wasn’t deleted", logged as a confirmed failure', refused.body.code === 'DELETE_FAILED' && refused.body.error.startsWith('Your account wasn’t deleted. You can try again.') && refused.log[0]?.event === 'deletion_confirmed_failed' && (refused.log[0] as any).status === 422 && await exists(U.id), JSON.stringify([refused.body, refused.log]))
    fault({ match: uPath, method: 'DELETE', status: 502 })
    const gateway = await attempt(U)
    check('a gateway error stays unknown even though the account is there, and is logged as unknown', gateway.status === 502 && gateway.body.code === 'DELETE_OUTCOME_UNKNOWN' && gateway.body.error.startsWith('We couldn’t confirm whether your account was deleted.') && !('accountDeleted' in gateway.body) && gateway.log[0]?.event === 'deletion_outcome_unknown', JSON.stringify([gateway.body, gateway.log]))
    fault()
    const afterwards = await attempt(U)
    check('retry after those failures deletes the account', afterwards.status === 200 && !(await exists(U.id)) && afterwards.log.length === 0, JSON.stringify(afterwards.body))
    owned.splice(owned.indexOf(U.id), 1)

    console.log('\nAnswer lost after a successful deletion')
    const V = await student('df')
    fault({ match: '/auth/v1/admin/users/' + V.id, method: 'DELETE', drop: true })
    const lost = await attempt(V)
    check('the account is gone but the answer was lost: reported as unknown, never as "wasn’t deleted"', lost.status === 502 && lost.body.code === 'DELETE_OUTCOME_UNKNOWN' && lost.body.error.startsWith('We couldn’t confirm whether your account was deleted.') && !/wasn’t deleted/.test(lost.body.error) && !(await exists(V.id)) && lost.log[0]?.event === 'deletion_outcome_unknown', JSON.stringify([lost.status, lost.body, lost.log]))
    fault()
    const repeat = await attempt(V)
    check('retry after it is harmless: signed out, no second deletion, no contradictory claim', repeat.status === 401 && !/wasn’t deleted/.test(JSON.stringify(repeat.body)), JSON.stringify(repeat.body))
    check('and the other student is still untouched', await exists(T.id) && (await listAll(T.id)).length === 1)
    const all = logged()
    check('no deletion log line holds an address or an account id', all.length >= 4 && !/@|[0-9a-f]{8}-[0-9a-f]{4}/i.test(JSON.stringify(all)), JSON.stringify(all))
    owned.splice(owned.indexOf(V.id), 1)
    fault()
  } finally {
    if (trigger) await pg.query('drop trigger if exists settings_comb_block on public.reminder_prefs').catch(() => {})
    await pg.query('drop function if exists public.settings_comb_block()').catch(() => {}); await pg.end().catch(() => {})
    await admin.storage.emptyBucket(bucket).catch(() => {}); await admin.storage.deleteBucket(bucket).catch(() => {})
    for (const id of owned.splice(0)) { const r = await admin.auth.admin.deleteUser(id); if (r.error) console.error('CLEANUP FAILED', id, r.error.message) }
  }
  finish()
})().catch(async e => { console.error('Crashed:', e); for (const id of owned.splice(0)) await admin.auth.admin.deleteUser(id).catch(() => {}); process.exit(1) })
