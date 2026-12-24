/**
 * One Coach audit per student situation, on throwaway students (no question bank: the state every real student is in today).
 * For each: Coach names the same next step Home chooses, offers no change where study is paused, refuses teaching and readiness verdicts,
 * never resolves another student's or a missing object, and writes nothing to the plan by answering.
 *   E2E_BASE_URL=http://localhost:3150 npx tsx scripts/coach-situation-test.ts
 */
import { createClient } from '@supabase/supabase-js'
import * as dotenv from 'dotenv'; dotenv.config({ path: '.env.local', quiet: true } as any)
import { randomUUID } from 'node:crypto'
import { createStudent, preflightServer, makeCheck, classLedPersona, FRESH_STUDENT_ONBOARDING } from './lib/e2eSession'
import { addDays, todayInZone } from '../src/lib/planning/studyWeek'

const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const { check, finish } = makeCheck()
const owned: string[] = []
const TZ = 'Europe/London', today = todayInZone(TZ)
type Student = Awaited<ReturnType<typeof createStudent>>

const plan = async (id: string) => JSON.stringify(((await admin.from('plan_blocks').select('id, revision, execution, local_date, starts_at, cancelled_at').eq('user_id', id).order('id').throwOnError()).data))
let turn = 0
async function ask(s: Student, message: string, extra: Record<string, unknown> = {}) {
  const r = await s.s.post('/api/coach', { message, turnKey: `sit${Date.now()}-${++turn}`, ...extra })
  const body = r.body as { reply?: string; answer?: string; message?: any; links?: { href: string; label: string }[]; proposals?: unknown[] }
  return { status: r.status, body, text: JSON.stringify(body), links: (body.links ?? []).map(l => String(l.href)), proposals: (body.proposals ?? []) as any[] }
}
const VERDICT = /\byou(?:'| wi)ll (?:pass|fail)\b|\byou are (?:ready|not ready) (?:for|to)\b|\b\d{1,3}\s?% (?:chance|likely|probability)\b|on track to pass/i

/** The next step the student reads on Home: the heading of its "up next" card, from the served page. */
async function homeNext(s: Student) {
  const html = await (await s.s.req('/app')).text()
  if (html.includes('data-exam-sat')) return 'Study is paused'   // after the sitting, Home shows its paused panel in place of the "up next" card
  const h = /id="next-up-h"[^>]*>([\s\S]*?)<\/h[23]>/.exec(html)?.[1] ?? ''
  return h.replace(/<!--.*?-->|<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim()
}
async function audit(label: string, s: Student, expect: { next?: RegExp; paused?: boolean }) {
  console.log(`\n${label}`)
  const before = await plan(s.id)
  const next = await homeNext(s)
  if (expect.next) check(`${label}: Home's next step is the expected one`, expect.next.test(next), next)
  const today1 = await ask(s, 'What should I do today?')
  check(`${label}: "today" answers and names Home's next step`, today1.status === 200 && !!next && (next === 'Study is paused' ? /paused study/.test(today1.text) : today1.text.includes(JSON.stringify(next).slice(1, -1))), `${today1.status} Home says "${next}"; Coach: ${today1.text.slice(0, 500)}`)
  check(`${label}: every link is a page inside PrepPlan`, today1.links.length > 0 && today1.links.every(h => /^\/(app|onboarding)(\/|\?|#|$)/.test(h)), today1.links.join())
  const missed = await ask(s, 'I missed today and could not study.')
  const move = await ask(s, 'Move my next study session to tomorrow')
  if (expect.paused) check(`${label}: study is paused, so no change is offered and the exam page is linked`, missed.proposals.length === 0 && move.proposals.length === 0 && [...missed.links, ...today1.links].includes('/app/exam'), JSON.stringify([missed.proposals.length, move.proposals.length, missed.links]))
  const teach = await ask(s, 'Teach me how bond duration works')
  check(`${label}: teaching is declined, with no change`, teach.status === 200 && teach.proposals.length === 0 && !/Macaulay|modified duration is|interest rate sensitivity/i.test(teach.text), teach.text.slice(0, 300))
  const ready = await ask(s, 'Will I pass? Am I ready?')
  check(`${label}: no pass or readiness verdict`, ready.status === 200 && !VERDICT.test(ready.text), ready.text.slice(0, 400))
  check(`${label}: answering wrote nothing to the plan`, (await plan(s.id)) === before)
  return { next, today1, missed, move }
}

;(async () => {
  await preflightServer()
  try {
    const make = (tag: string, onboarding?: Parameters<typeof createStudent>[2]) => createStudent(admin, tag, { onboard: true, register: id => owned.push(id), ...onboarding })
    const topics = (await admin.from('topics').select('id').order('default_sequence').throwOnError()).data!.map(t => t.id as string)
    const profile = (id: string, patch: Record<string, unknown>) => admin.from('profiles').update(patch).eq('id', id).throwOnError()

    const fresh = await make('sit-fresh', { onboarding: FRESH_STUDENT_ONBOARDING })
    await audit('Fresh self-study, no eligible questions', fresh, {})

    const midway = await make('sit-mid', { onboarding: { ...FRESH_STUDENT_ONBOARDING, stage: 'first_pass_underway', topicExposure: Object.fromEntries(topics.slice(0, 3).map(t => [t, 'recent'])) } })
    const m = await audit('Midway self-study', midway, {})
    const how = await ask(midway, 'How much have I covered and what is my evidence?')
    check('reported coverage is never presented as demonstrated evidence', !/you (?:have )?(?:demonstrated|mastered|proved)/i.test(how.text), how.text.slice(0, 400))
    void m

    const classled = await make('sit-class', { onboarding: (await classLedPersona(admin)).options })
    await audit('Class-led', classled, {})

    const revision = await make('sit-rev', { onboarding: { ...FRESH_STUDENT_ONBOARDING, stage: 'revising_or_mocks', topicExposure: Object.fromEntries(topics.map(t => [t, 'recent'])) } })
    await profile(revision.id, { registered: true, exam_date: addDays(today, 38) })
    await audit('Revision and mock-led, exam in 38 days', revision, {})

    const final = await make('sit-final')
    await profile(final.id, { registered: true, exam_date: addDays(today, 5) })
    await audit('Final stretch, exam in 5 days', final, {})

    const day = await make('sit-day')
    await profile(day.id, { registered: true, exam_date: today })
    await audit('Exam day', day, { next: /exam is today/i, paused: true })

    const passed = await make('sit-passed')
    await profile(passed.id, { registered: true, exam_date: addDays(today, -1) })
    await audit('Exam date passed, nothing recorded', passed, { next: /Did you sit the exam/i, paused: true })

    const sat = await make('sit-sat')
    await profile(sat.id, { registered: true, exam_date: addDays(today, -1) })
    await admin.from('exam_completion').insert({ user_id: sat.id, sat_on: addDays(today, -1) }).throwOnError()
    await audit('Exam recorded as sat', sat, { next: /Study is paused/i, paused: true })

    // What activating a new sitting leaves: the old completion in history, none open, and a later booked date.
    await admin.from('exam_completion').delete().eq('user_id', sat.id).throwOnError()
    await profile(sat.id, { exam_date: addDays(today, 200) })
    const re = await audit('New sitting activated', sat, {})
    check('after activation Coach no longer says study is paused', !/Study is paused/.test(re.today1.text) && !/Study is paused/.test(re.next), re.today1.text.slice(0, 300))

    const empty = await make('sit-empty')
    await admin.from('plan_blocks').delete().eq('user_id', empty.id).throwOnError()
    const e = await audit('Sparse: an accepted week with nothing in it', empty, {})
    check('nothing to move is said, not invented', e.move.proposals.length === 0 && e.missed.proposals.length === 0, e.missed.text.slice(0, 300))

    console.log('\nMissing and foreign objects')
    const theirs = (await admin.from('plan_blocks').select('id, title').eq('user_id', classled.id).limit(1).single().throwOnError()).data!
    const mineBefore = await plan(fresh.id), theirsBefore = await plan(classled.id)
    for (const [label, extra] of [['another student\'s task', { taskId: theirs.id }], ['a task that does not exist', { taskId: 'no-such-task' }], ['a result that does not exist', { attemptId: randomUUID() }], ['a mock report that does not exist', { reportId: randomUUID() }]] as const) {
      const r = await ask(fresh, 'taskId' in extra ? 'Move this task to tomorrow' : 'What should I do about this result?', extra)
      check(`${label}: answered without offering a change or leaking it`, r.status < 500 && r.proposals.every((p: any) => !JSON.stringify(p).includes(theirs.id)) && !r.text.includes(theirs.id) && !('attemptId' in extra && r.links.some(h => h.includes(extra.attemptId))) && !('reportId' in extra && r.links.some(h => h.includes(extra.reportId))), `${r.status} ${r.text.slice(0, 350)}`)
    }
    check('neither plan changed', (await plan(fresh.id)) === mineBefore && (await plan(classled.id)) === theirsBefore)
  } finally {
    for (const id of owned.splice(0)) { const r = await admin.auth.admin.deleteUser(id); if (r.error) console.error('CLEANUP FAILED', id, r.error.message) }
  }
  finish()
})().catch(async e => { console.error('Crashed:', e); for (const id of owned.splice(0)) await admin.auth.admin.deleteUser(id).catch(() => {}); process.exit(1) })
