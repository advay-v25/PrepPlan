/**
 * A run-owned self-study student whose open week can be reviewed on a student-local Saturday, for service and database checks.
 * Local stack only. No zone is on a Saturday at every hour of the week (about 38 hours of the week have one), so the review is read at an
 * INSTANT chosen inside the student's own Saturday: `at`. Previews take that instant; acceptance reads the database clock, and the
 * instant is never earlier than the real one, so nothing it plans is in the past and the draft has not expired.
 * What this proves: the planner's rules on a Saturday. What it cannot prove: that a real Saturday has elapsed (the browser lane does that, in a real Saturday zone).
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDays, todayInZone, utcToZonedParts, weekdayOf, zonedTimeToUtc } from '../../src/lib/planning/studyWeek'

export const ZONE = 'Etc/GMT+12'   // the latest local clock on earth, so the next Monday is as far from the real instant as it can be

export type Fixture = Awaited<ReturnType<typeof saturdayStudent>>

export async function saturdayStudent(admin: SupabaseClient<any, any, any>, opts: { prefix: string; owned: string[]; zone?: string; mock?: boolean; classes?: number[]; /** The open week ends on the Saturday (what a class-led week leaves when classes stop): FIXTURE, a dated column moved on the owned student's cycle only. */ endsOnSaturday?: boolean; /** A former class-led student whose classes are marked finished. FIXTURE. */ classesFinished?: boolean; /** When the student joined: a student-local time on a Saturday of the coming week (e.g. '20:33'); default is the real instant. */ joinAtSaturday?: string }) {
  const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  const zone = opts.zone ?? ZONE
  const { saveExam, saveRoute, savePosition, saveWeek } = await import('../../src/lib/onboarding/service')
  const { generatePreview } = await import('../../src/lib/onboarding/previewService')
  const email = `integ+${opts.prefix}${Date.now()}${opts.owned.length}@example.com`, password = `Pw-${crypto.randomUUID()}`
  const made = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  const id = made.data.user!.id; opts.owned.push(id)
  await admin.from('profiles').upsert({ id, onboarding_status: 'not_started' }).throwOnError()
  const { data: w } = await admin.from('exam_windows').select('id').eq('year', 2027).order('window_opens', { ascending: false }).limit(1).single()
  await saveExam(id, { examWindowId: (w as { id: string }).id, registered: false, examDate: null, timezone: zone })
  await saveRoute(id, opts.classes
    ? { prepMode: 'instructor_led', classPattern: 'fixed', recurringClasses: [{ label: 'Class', weekdays: opts.classes, startTime: '18:00', endTime: '19:30' }], nextClass: null }
    : { prepMode: 'self_study', classPattern: 'none', recurringClasses: [], nextClass: null })
  await savePosition(id, { stage: 'starting_fresh', topicExposure: {} })
  await saveWeek(id, { availabilityMode: 'windows', windows: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startTime: '00:00', endTime: '23:59' })), commitments: [], maxSessionMinutes: 45 })
  const me = createClient(URL, ANON, { auth: { persistSession: false } })
  await me.auth.signInWithPassword({ email, password })
  let joined = new Date()
  if (opts.joinAtSaturday) {
    let d = todayInZone(zone, joined); while (weekdayOf(d) !== 6) d = addDays(d, 1)
    joined = new Date(Math.max(zonedTimeToUtc(d, opts.joinAtSaturday, zone).getTime(), joined.getTime()))
  }
  const first = await generatePreview(id, { now: joined })
  const draft = ((await admin.from('plan_drafts').select('revision').eq('id', first.draftId).single().throwOnError()).data as { revision: number })
  const ok = await me.rpc('accept_onboarding_preview', { p_draft_id: first.draftId, p_expected_revision: draft.revision })
  if (ok.error) throw new Error(ok.error.message)

  const cycle = async () => (await admin.from('planning_cycles').select('id, starts_at_local, ends_at_local, status').eq('user_id', id).eq('status', 'active').maybeSingle().throwOnError()).data as { id: string; starts_at_local: string; ends_at_local: string; status: string } | null
  if (opts.endsOnSaturday) {
    const c0 = (await cycle())!
    await admin.from('planning_cycles').update({ ends_at_local: addDays(c0.ends_at_local, -1), anchor_day: 6 }).eq('id', c0.id).throwOnError()
    await admin.from('plan_blocks').update({ local_date: addDays(c0.ends_at_local, -1) }).eq('cycle_id', c0.id).eq('local_date', c0.ends_at_local).throwOnError()
  }
  if (opts.classesFinished) await admin.from('profiles').update({ prep_mode: 'instructor_led', class_pattern: 'fixed', classes_completed_at: new Date().toISOString() }).eq('id', id).throwOnError()
  const open = (await cycle())!
  /** The student's own Saturday of the open week at 14:00, or the real instant when that has already passed. */
  const satDate = (() => { let d = open.ends_at_local; while (weekdayOf(d) !== 6) d = addDays(d, -1); return d })()   // the last Saturday of the open week
  const at = new Date(Math.max(zonedTimeToUtc(satDate, '14:00', zone).getTime(), Date.now(), joined.getTime() + 60_000))
  /** The student recorded that they took their mock outside the app and chose it as this week's assessment: a gate the review accepts before Sunday. */
  const recordMock = async () => {
    await admin.from('mock_outcomes').insert({ user_id: id, planned_date: satDate, actual_date: satDate, kind: 'provider_mock', outcome: 'taken', reported_result: '48% (synthetic self-report fixture)', choice_at_record: 'use_mock' }).throwOnError()
  }
  if (opts.mock !== false) await recordMock()
  const review = await import('../../src/lib/planning/weeklyReview/service')
  return {
    id, email, password, zone, me, open, joined, satDate, at, cycle, recordMock, review,
    local: utcToZonedParts(at, zone),
    state: (now = at) => review.getWeeklyReviewState(id, now),
    /** Answers every unfinished task as "not done, continue it" unless `answer` says otherwise. */
    preview: async (answer: (t: { id: string }) => unknown = () => ({ happened: 'not_done', next: 'continue' }), now = at) => {
      const s = await review.getWeeklyReviewState(id, now)
      if (s.status !== 'active') throw new Error('no open week')
      const choices = Object.fromEntries(s.dueTasks.map(t => [t.id, answer(t)]))
      return review.previewWeeklyTransition(id, { cycleId: s.cycle.id, choices, acknowledgeNoPaper: true }, now)
    },
    accept: (draftId: string) => review.acceptWeeklyTransition(me, draftId),
    /** Everything a review can write, so "nothing was written" and "written once" are exact. */
    written: async () => ({
      cycles: (await admin.from('planning_cycles').select('id, starts_at_local, ends_at_local, status').eq('user_id', id).order('starts_at_local').throwOnError()).data!,
      tasks: (await admin.from('plan_blocks').select('id, cycle_id, local_date, execution, revision, task_type, cancelled_at').eq('user_id', id).order('id').throwOnError()).data!,
      reviews: (await admin.from('weekly_reviews').select('id, cycle_id').eq('user_id', id).throwOnError()).data!.length,
      events: (await admin.from('task_events').select('id').eq('user_id', id).throwOnError()).data!.length,
    }),
    todayAt: todayInZone(zone, at),
  }
}
