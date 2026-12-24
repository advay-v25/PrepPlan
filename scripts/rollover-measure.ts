/**
 * The weekly-review preview (the route the week-boundary rule is read by), Home and Calendar, counted and timed on a production-style local build for
 * three equivalent students whose week has ended: a normal Monday-Sunday self-study week, a week stored as ending on Saturday (the rollover), and a
 * class-led week. Owned students on the isolated local stack, deleted by id.
 *   app started with TRACE_READS=1, then:  E2E_READ_TRACE=<app log> npx tsx scripts/rollover-measure.ts
 */
import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { classLedPersona, createSession, createStudent, FRESH_STUDENT_ONBOARDING } from './lib/e2eSession'
import { shiftStudentTimeline } from './lib/timeFixture'
import { addDays, todayInZone, weekdayOf } from '../src/lib/planning/studyWeek'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!, trace = process.env.E2E_READ_TRACE!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new URL(url).origin) || !trace) throw new Error('Local stack only: source its stack.env and set E2E_READ_TRACE.')
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const N = Number(process.env.SAMPLES ?? 20)
const q = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]) }

async function measure(label: string, call: () => Promise<Response>) {
  const ms: number[] = []; let reads = 0, rpcs = 0
  for (let i = 0; i < N + 3; i++) {   // three warm-up calls are not counted
    const at = fs.statSync(trace).size, t = performance.now(), r = await call(); await r.arrayBuffer()
    const took = performance.now() - t
    if (!r.ok) throw new Error(`${label}: ${r.status}`)
    await new Promise(done => setTimeout(done, 40))
    const lines = fs.readFileSync(trace).subarray(at).toString().split('\n').filter(l => l.startsWith('[reads] '))
    if (i >= 3) { ms.push(took); reads = lines.filter(l => / (GET|HEAD) /.test(l)).length; rpcs = lines.filter(l => / rpc\//.test(l)).length }
  }
  console.log(`  ${label.padEnd(34)} reads ${String(reads).padStart(3)}  rpc ${String(rpcs).padStart(2)}  warm p50 ${String(q(ms, 0.5)).padStart(4)} ms  p95 ${String(q(ms, 0.95)).padStart(4)} ms`)
}

async function main() {
  const owned: string[] = []
  const zone = 'Europe/London', today = todayInZone(zone)
  try {
    const klass = (await classLedPersona(admin)).options
    for (const [name, options, endsSaturday] of [['normal self-study week', FRESH_STUDENT_ONBOARDING, false], ['week stored ending Saturday', FRESH_STUDENT_ONBOARDING, true], ['class-led week', klass, false]] as const) {
      const st = await createStudent(admin, 'roll-measure', { onboard: true, register: id => owned.push(id), onboarding: options })
      const open = async () => (await admin.from('planning_cycles').select('id, starts_at_local, ends_at_local').eq('user_id', st.id).eq('status', 'active').single().throwOnError()).data!
      // The week has ended: moved back whole weeks until its last day is behind today.
      let c = await open()
      const weeks = Math.floor((Date.parse(c.ends_at_local) - Date.parse(today)) / (7 * 86_400_000)) + 1
      await shiftStudentTimeline(st.id, weeks, owned); c = await open()
      if (endsSaturday) {
        let saturday = c.ends_at_local; while (weekdayOf(saturday) !== 6) saturday = addDays(saturday, -1)
        await admin.from('planning_cycles').update({ ends_at_local: saturday, anchor_day: 6 }).eq('id', c.id).throwOnError(); c = await open()
      }
      const s = createSession(admin, st.email); if (!(await s.signIn())) throw new Error('sign-in failed')
      const due = (await admin.from('plan_blocks').select('id').eq('user_id', st.id).eq('cycle_id', c.id).is('cancelled_at', null).neq('task_type', 'diagnostic').in('execution', ['not_started', 'in_progress', 'partial', 'deferred']).throwOnError()).data!
      const body = JSON.stringify({ cycleId: c.id, choices: Object.fromEntries(due.map(t => [t.id, { happened: 'completed' }])), acknowledgeNoPaper: true })
      const post = () => s.req('/api/weekly-review/preview', { method: 'POST', headers: { 'content-type': 'application/json', origin: process.env.E2E_BASE_URL! }, body })
      const first = await (await post()).json() as { ok: boolean; next?: { week: { startDate: string; endDate: string } }; error?: string; message?: string }
      if (!first.ok) throw new Error(`${name}: ${first.error ?? first.message}`)
      console.log(`${name}: stored ${c.starts_at_local}..${c.ends_at_local}, offered ${first.next!.week.startDate}..${first.next!.week.endDate}`)
      await measure('preview POST', post)
      await measure('Home', () => s.req('/app'))
      await measure('Calendar', () => s.req('/app/calendar'))
    }
  } finally { for (const id of owned) await admin.auth.admin.deleteUser(id) }
}
main().catch(e => { console.error(e); process.exit(1) })
