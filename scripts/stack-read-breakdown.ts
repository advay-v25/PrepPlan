/**
 * Which resources one request to each route reads (from the server's TRACE_READS output) and how long it takes. Local stack only (see scripts/local-stack.cjs).
 * Fixture students, deleted by id. One persona per EXAM_IN entry: "none" (long horizon) or days until a booked exam. PERSONA=history|owed shapes the student.
 *   SAMPLES=15 adds first-request time and warm p50/p95; EVIDENCE=<file> writes the numbers. With the server's TRACE_CALLERS=1: SAME=1 groups identical queries, BY_CALLER=1 names the callers (readable on the dev server).
 */
import { createClient } from '@supabase/supabase-js'
import { createStudent, FRESH_STUDENT_ONBOARDING, classLedPersona, createSession } from './lib/e2eSession'
import fs from 'node:fs'
const trace = process.env.E2E_READ_TRACE!, url = process.env.NEXT_PUBLIC_SUPABASE_URL!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new URL(url).origin) || !trace) throw new Error('Local stack only: source its stack.env and set E2E_READ_TRACE.')
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!)
const samples = Number(process.env.SAMPLES ?? 0)
const q = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]) }

async function main() {
  const ids: string[] = [], out: unknown[] = []
  try {
    for (const persona of (process.env.EXAM_IN ?? 'none').split(',')) {
      const owed = process.env.PERSONA === 'owed'
      const weekday = new Date().getUTCDay()
      const st = await createStudent(admin, `rbd${persona}`, { onboard: true, register: id => ids.push(id), onboarding: owed
        ? { ...(await classLedPersona(admin)).options, classes: [{ weekday }, { weekday: (weekday + 2) % 7 }] } : FRESH_STUDENT_ONBOARDING })
      if (persona !== 'none') await admin.from('profiles').update({ registered: true, exam_date: new Date(Date.now() + Number(persona) * 86_400_000).toISOString().slice(0, 10) }).eq('id', st.id).throwOnError()   // final-week / final-preparation persona
      const s = createSession(admin, st.email); if (!(await s.signIn())) throw new Error('sign-in failed')
      if (owed) {      // class-led, one logged class whose follow-up found no free time, so it stays owed
        const cycle = (await admin.from('planning_cycles').select('id').eq('user_id', st.id).eq('status', 'active').single()).data!.id
        const today = new Date().toISOString().slice(0, 10), back = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10)
        await admin.from('planning_cycles').update({ starts_at_local: back(9), ends_at_local: back(-9) }).eq('id', cycle).throwOnError()
        await admin.from('plan_blocks').delete().eq('user_id', st.id).eq('cycle_id', cycle).throwOnError()
        await admin.from('availability_windows').delete().eq('user_id', st.id).throwOnError()
        const ctx = (await s.json('/api/class-log/context')).body.context
        const occ = ctx.occurrences.find((o: { status: string }) => o.status === 'pending')
        const outcome = (await admin.from('reading_los').select('id').order('reading_id').order('sequence').limit(1).single()).data!.id
        const body = { classDate: occ.date, occurrenceKey: occ.key, kind: 'covered', items: [{ outcomeId: outcome, extent: 'full' }] }
        const pv = (await s.post('/api/class-log/preview', body)).body
        const done = (await s.post('/api/class-log/confirm', { ...body, idempotencyKey: crypto.randomUUID(), fingerprint: pv.fingerprint })).body
        if (done?.ok !== true) throw new Error(`owed persona: ${JSON.stringify([pv, done]).slice(0, 300)}`)
        console.log(`  [owed] ${pv.summary?.remainingMinutes} min of class follow-up left unplaced`)
      }
      if (process.env.PERSONA === 'history') {     // the same history persona scripts/baseline-measure.ts builds: planned study sittings logged as completed
        const { data: blocks } = await admin.from('plan_blocks').select('id,revision,lm_id,outcome_id').eq('user_id', st.id).eq('task_type', 'study').is('cancelled_at', null).order('local_date').limit(Number(process.env.HISTORY_BLOCKS ?? 6))
        for (const b of blocks ?? []) {
          const o = b.outcome_id ?? (await admin.from('reading_los').select('id').eq('reading_id', b.lm_id!).order('sequence').limit(1).single()).data!.id
          const r = await s.post('/api/log-learning/planned', { task_id: b.id, expected_revision: b.revision, execution: 'completed', duration_minutes: 40, outcome_ids: [o], idempotency_key: crypto.randomUUID() })
          if (r.body?.ok !== true) throw new Error(JSON.stringify(r.body).slice(0, 200))
        }
      }
      for (const route of (process.env.ROUTES ?? '/app,/app/calendar,/app/tests').split(',')) {
        const get = async () => { const t = performance.now(); const r = await s.req(route); await r.arrayBuffer(); if (!r.ok) throw new Error(`HTTP ${r.status} ${route}`); return performance.now() - t }
        const first = await get()                                                  // first request for this student and route, then warm
        const at = fs.statSync(trace).size
        await get()
        const lines = fs.readFileSync(trace).subarray(at).toString().split('\n').filter(l => l.startsWith('[reads]'))
        const by = new Map<string, number>()
        for (const l of lines) { const m = l.match(/^\[reads\] \S+ (GET|HEAD|POST) (\S+)(?: (#\S+))?(?: @(\S+))?/); if (m) { const k = `${m[1]} ${m[2].replace(/\?.*/, '')}${m[3] && process.env.SAME === '1' ? ' ' + m[3] : ''}${m[4] && process.env.BY_CALLER === '1' ? ' @' + m[4] : ''}`; by.set(k, (by.get(k) ?? 0) + 1) } }
        const rpcs = lines.filter(l => / POST rpc\//.test(l)).length
        const warm: number[] = []; for (let i = 0; i < samples; i++) warm.push(await get())
        const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, Number(process.env.TOP ?? 25))
        const row = { persona: persona === 'none' ? 'long horizon' : `exam in ${persona} days`, route, calls: lines.length, rpcs, distinct: by.size, ...(samples ? { samples, firstMs: Math.round(first), warmP50: q(warm, 0.5), warmP95: q(warm, 0.95) } : {}) }
        out.push({ ...row, top: Object.fromEntries(top.slice(0, 12)) })
        console.log(`\n== ${JSON.stringify(row)}`)
        console.table(top.map(([k, n]) => ({ call: k, n })))
      }
    }
  } finally {
    for (const id of ids) await admin.auth.admin.deleteUser(id)
    if (process.env.EVIDENCE) fs.writeFileSync(process.env.EVIDENCE, JSON.stringify({ at: new Date().toISOString(), persona: process.env.PERSONA ?? 'fresh', history: process.env.PERSONA === 'history', routes: out }, null, 1))
  }
}
main().catch(e => { console.error(e); process.exit(1) })
