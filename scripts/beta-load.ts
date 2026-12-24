/**
 * A modest, bounded local load for the private beta on the production-style app: concurrent reads, weekly previews, Coach questions and reminder
 * batches over four kinds of account (fresh, long history, owed work, final stretch). Reports sample size, concurrency, first (cold) and warm
 * p50/p95 and every failure. Owned students on the isolated local stack, deleted by id. It says nothing about hosted latency.
 *   (set -a; . <stack dir>/stack.env; set +a; E2E_BASE_URL=http://localhost:3150 npx tsx scripts/beta-load.ts)
 */
import { createClient } from '@supabase/supabase-js'
import { createSession, createStudent, FRESH_STUDENT_ONBOARDING } from './lib/e2eSession'
import { shiftStudentTimeline } from './lib/timeFixture'
import { addDays, todayInZone } from '../src/lib/planning/studyWeek'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!, BASE = process.env.E2E_BASE_URL!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new URL(url).origin) || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(BASE)) throw new Error('Local stack and local app only.')
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const HISTORY = Number(process.env.HISTORY_WEEKS ?? 10), OWED = Number(process.env.OWED_WEEKS ?? 3)
const q = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] ?? 0) }
let failures = 0

type Persona = { name: string; id: string; s: ReturnType<typeof createSession> }
const json = { 'content-type': 'application/json', origin: BASE }

async function pool(label: string, concurrency: number, calls: (() => Promise<number>)[]) {
  const ms: number[] = [], bad: number[] = []
  let next = 0
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < calls.length) {
      const call = calls[next++], at = performance.now()
      const status = await call().catch(() => 0)
      ms.push(performance.now() - at)
      if (status < 200 || status >= 300) bad.push(status)
    }
  }))
  failures += bad.length
  console.log(`  ${label.padEnd(34)} n ${String(ms.length).padStart(3)}  c ${String(concurrency).padStart(2)}  p50 ${String(q(ms, 0.5)).padStart(5)} ms  p95 ${String(q(ms, 0.95)).padStart(5)} ms  max ${String(q(ms, 1)).padStart(5)} ms  failed ${bad.length}${bad.length ? ` (${[...new Set(bad)].join(',')})` : ''}`)
}

async function reviewBody(p: Persona, happened: 'completed' | 'not_done') {
  const cycle = (await admin.from('planning_cycles').select('id').eq('user_id', p.id).eq('status', 'active').single().throwOnError()).data!.id as string
  const due = (await admin.from('plan_blocks').select('id').eq('user_id', p.id).eq('cycle_id', cycle).is('cancelled_at', null).neq('task_type', 'diagnostic').in('execution', ['not_started', 'in_progress', 'partial', 'deferred']).throwOnError()).data!
  return JSON.stringify({ cycleId: cycle, choices: Object.fromEntries(due.map(t => [t.id, happened === 'completed' ? { happened } : { happened, next: 'continue' }])), acknowledgeNoPaper: true })
}

async function main() {
  const owned: string[] = []
  const today = todayInZone('Europe/London')
  try {
    const personas: Persona[] = []
    for (const name of ['fresh', 'long history', 'owed work', 'final stretch']) {
      const st = await createStudent(admin, 'load', { onboard: true, register: id => owned.push(id), onboarding: FRESH_STUDENT_ONBOARDING })
      const s = createSession(admin, st.email); if (!(await s.signIn())) throw new Error('sign-in failed')
      const p = { name, id: st.id, s }
      const weeks = name === 'long history' ? HISTORY : name === 'owed work' ? OWED : 0
      for (let w = 0; w < weeks; w++) {
        await shiftStudentTimeline(st.id, 1, owned)
        const prepared = await (await s.req('/api/weekly-review/preview', { method: 'POST', headers: json, body: await reviewBody(p, name === 'owed work' ? 'not_done' : 'completed') })).json() as { ok: boolean; draftId?: string; message?: string }
        if (!prepared.ok) throw new Error(`${name} week ${w + 1}: ${prepared.message}`)
        const saved = await s.req('/api/weekly-review/accept', { method: 'POST', headers: json, body: JSON.stringify({ draftId: prepared.draftId }) })
        if (!saved.ok) throw new Error(`${name} week ${w + 1}: accept ${saved.status}`)
      }
      if (name === 'final stretch') await admin.from('profiles').update({ registered: true, exam_date: addDays(today, 5) }).eq('id', st.id).throwOnError()
      const count = (await admin.from('plan_blocks').select('id', { count: 'exact', head: true }).eq('user_id', st.id)).count
      console.log(`account "${name}": ${weeks} reviewed week(s), ${count} task rows`)
      personas.push(p)
    }
    const get = (p: Persona, path: string) => async () => { const r = await p.s.req(path, { signal: AbortSignal.timeout(45_000) }); await r.arrayBuffer(); return r.status }

    console.log('\nFirst request per page (cold for that account)')
    for (const p of personas) for (const path of ['/app', '/app/calendar', '/app/tests']) await pool(`${p.name} ${path}`, 1, [get(p, path)])
    console.log('\nWarm reads')
    for (const path of ['/app', '/app/calendar', '/app/tests', '/app/curriculum?view=roadmap']) await pool(`${path} (all four accounts)`, 8, Array.from({ length: 80 }, (_, i) => get(personas[i % 4], path)))
    // Every account's week has now ended, so a review is open and a reminder is due; one account also has a mock booked.
    for (const p of personas) await shiftStudentTimeline(p.id, 3, owned)
    await admin.from('mock_appointments').insert({ user_id: personas[0].id, kind: 'provider_mock', planned_date: addDays(today, 2), start_time: '18:00', duration_minutes: 270, label: 'Booked mock', status: 'planned' }).throwOnError()
    console.log('\nWeekly preview (writes a draft only), one at a time per account, four accounts together')
    const bodies = await Promise.all(personas.map(p => reviewBody(p, 'completed')))
    await pool('POST /api/weekly-review/preview', 4, Array.from({ length: 40 }, (_, i) => async () => { const k = i % 4; const r = await personas[k].s.req('/api/weekly-review/preview', { method: 'POST', headers: json, body: bodies[k] }); const b = await r.json() as { ok: boolean }; return r.ok && !b.ok ? 299 : r.status }))
    console.log('\nCoach questions (no model provider: the built-in answer)')
    await pool('POST /api/coach', 4, Array.from({ length: 24 }, (_, i) => async () => (await personas[i % 4].s.post('/api/coach', { message: 'What should I do today?', turnKey: `load-${Date.now()}-${i}` })).status))
    console.log('\nReminder batches, four workers at once')
    await admin.from('reminder_prefs').upsert(personas.map(p => ({ user_id: p.id, assessment_reminders: true, weekly_review_reminders: true }))).then(r => { if (r.error) console.log(`  (preferences not set: ${r.error.message})`) })
    const { syncReminderBatch } = await import('../src/lib/reminders/worker')
    await pool('syncReminderBatch()', 4, Array.from({ length: 12 }, () => async () => { await syncReminderBatch(); return 200 }))
    const jobs = (await admin.from('reminder_jobs').select('user_id, job_key').in('user_id', owned)).data ?? []
    const keys = new Set(jobs.map(j => j.job_key))
    console.log(`  jobs for these accounts: ${jobs.length}, distinct: ${keys.size}`)
    if (!jobs.length) { failures++; console.log('  ✗ no reminder job was scheduled, so the batch was not exercised') }
    if (keys.size !== jobs.length) { failures++; console.log('  ✗ duplicate reminder jobs') }
  } finally { for (const id of owned) await admin.auth.admin.deleteUser(id) }
  console.log(`\nfailed requests or batches: ${failures}`)
  process.exit(failures ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
