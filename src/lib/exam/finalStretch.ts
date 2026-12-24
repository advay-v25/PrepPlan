import { daysBetween } from '../planning/studyWeek'
import { packWhole } from '../planning/pulse/gaps'
import { MOCK_MINUTES } from '../tests/limits'
import type { MockEstimates } from './mockTransition'
import { forecastBeforeRunway, type ForecastDay } from './runwayForecast'

/**
 * Where the student is relative to the exam, and what the final stretch should ask of them (pure).
 *
 * Phases come from the student's OWN exam date and their own "I sat the exam" statement. A date, a window ending or a score never
 * establishes that the exam was sat: after the date it only asks. Study prompts pause only once the student says they sat it.
 */
export type ExamPhase = 'no_date' | 'long_horizon' | 'final_preparation' | 'final_week' | 'exam_day' | 'awaiting_status' | 'sat'
export const FINAL_PREPARATION_DAYS = 56   // the founder's "final eight weeks"
export const FINAL_WEEK_DAYS = 7

export type PhaseInput = { today: string; examDate: string | null; satOn: string | null; windowCloses?: string | null; windowConfirmed?: boolean | null }
export type PhaseResult = { phase: ExamPhase; daysToExam: number | null; note: string }

export function examPhase(i: PhaseInput): PhaseResult {
  if (i.satOn) return { phase: 'sat', daysToExam: null, note: `You told us you sat the exam on ${i.satOn}. Study prompts are paused and your history is kept.` }
  if (!i.examDate) return { phase: 'no_date', daysToExam: null, note: 'You have not set an exam date.' }
  const days = daysBetween(i.today, i.examDate)
  if (days < 0) return { phase: 'awaiting_status', daysToExam: days, note: `Your exam date (${i.examDate}) has passed. PrepPlan cannot know whether you sat it: tell us, or move the date if it changed.` }
  if (i.windowCloses && i.windowConfirmed === false && i.windowCloses < i.today) return { phase: 'awaiting_status', daysToExam: days, note: `The exam window you picked ended on ${i.windowCloses} and was never confirmed. Tell us whether you sat the exam, or choose a new window.` }
  if (days === 0) return { phase: 'exam_day', daysToExam: 0, note: 'Your exam is today.' }
  if (days <= FINAL_WEEK_DAYS) return { phase: 'final_week', daysToExam: days, note: `${days} day${days === 1 ? '' : 's'} to your exam.` }
  if (days <= FINAL_PREPARATION_DAYS) return { phase: 'final_preparation', daysToExam: days, note: `${Math.ceil(days / 7)} weeks to your exam.` }
  return { phase: 'long_horizon', daysToExam: days, note: `${Math.ceil(days / 7)} weeks to your exam.` }
}

export type StretchKind = 'debrief' | 'fix' | 'maintenance' | 'check' | 'rehearsal' | 'logistics'
/** `on_calendar`: an accepted task already exists (the link opens it); `proposal`: new work goes through the existing proposal flow; `not_planned`: nothing is planned yet. */
export type StretchItem = { key: string; kind: StretchKind; title: string; why: string; href: string; minutes: number; status?: 'on_calendar' | 'proposal' | 'not_planned'; date?: string }
export type StretchInput = {
  phase: ExamPhase; daysToExam: number | null
  /** Real free gaps before the exam (net of commitments, bookings, accepted work and elapsed time): `week` is the next seven days, `all` runs to the last study day. */
  free: { week: ForecastDay[]; all: ForecastDay[]; maxSitting: number; estimates: MockEstimates }
  /** The open week's review falls before the exam, so a proposal made there can still be used. */
  reviewBeforeExam: boolean
  /** Accepted open sessions dated on or after the exam. */
  pastExamWork: number
  openRepairs: number
  revisionNext: { name: string; href: string; why: string; task?: { href: string; date: string } | null }[]
  /** An accepted repair task (open) if one exists, else the follow-up proposal (existing flow) for the newest result with open repairs. */
  repair?: { task: { href: string; date: string; title: string } | null; proposalHref: string | null } | null
  /** The next planned internal rehearsal, if any, and whether a rehearsal is already reserved. */
  rehearsal: { appointmentId: string; date: string; href: string; reserved: boolean } | null
  /** A finished rehearsal whose debrief has not been planned yet. */
  debriefHref: string | null
  externalMockSoon: { title: string; date: string; href: string } | null
  psm: 'done' | 'not_done' | 'unsure' | 'unknown'
}
export type StretchPlan = { headline: string; items: StretchItem[]; waits: { title: string; reason: string }[]; note: string }

const PRIORITY: StretchKind[] = ['debrief', 'fix', 'logistics', 'maintenance', 'check', 'rehearsal']
/** The first day holding both timed sessions, with room on later days for the debrief and follow-up; null when no day does. */
function rehearsalDay(f: StretchInput['free']): string | null {
  const rules = { maxSitting: f.maxSitting, minSitting: 15, dailyNewMinutes: 0 }
  for (const [n, d] of f.all.entries()) {
    const first = packWhole(d.gaps, MOCK_MINUTES)
    if (!first || !packWhole(first, MOCK_MINUTES)) continue
    const after = forecastBeforeRunway(f.all.slice(n + 1), [{ title: 'debrief', minutes: f.estimates.debrief }, { title: 'follow-up', minutes: f.estimates.followUp }], [], rules)
    if (!after.reservedUnplaced) return d.date
  }
  return null
}

const LOGISTICS = (d: number | null): StretchItem[] => [
  { key: 'logistics-centre', kind: 'logistics', title: 'Confirm your test-centre booking and ID', why: 'Check the booking, the address, the arrival time and the identification the centre needs. This is administration, not study.', href: '/app/calendar', minutes: 15 },
  { key: 'logistics-calculator', kind: 'logistics', title: 'Check your calculator is on the approved list', why: 'The exam allows only specific calculator models. Check yours against the CFA Institute list and make sure the battery is fresh.', href: '/app/calendar', minutes: 10 },
]

/** Builds the final stretch from what the student actually has; never invents work and never dumps the backlog. */
export function finalStretch(i: StretchInput): StretchPlan | null {
  if (!['final_preparation', 'final_week', 'exam_day'].includes(i.phase)) return null
  const week = i.phase !== 'final_preparation'
  const items: StretchItem[] = []
  const waits: StretchPlan['waits'] = []

  if (i.phase === 'exam_day') {
    return { headline: 'Exam day', items: [{ key: 'exam-day', kind: 'logistics', title: 'Your exam is today', why: 'Nothing new to learn. Check what else is on your calendar today and keep it simple.', href: '/app/calendar', minutes: 0 }], waits: [], note: 'You will be asked afterwards whether you sat it; nothing is assumed.' }
  }
  if (i.debriefHref) items.push({ key: 'debrief', kind: 'debrief', title: 'Debrief your last rehearsal', why: 'A short, manageable list of what the rehearsal showed. It is the most useful thing you can do with it.', href: i.debriefHref, minutes: 30 })
  if (i.openRepairs > 0) {
    const r = i.repair
    items.push(r?.task
      ? { key: 'fix', kind: 'fix', title: `Do your repair: ${r.task.title}`, why: `${i.openRepairs} concept${i.openRepairs === 1 ? '' : 's'} showed a gap. This repair is already on your calendar; repairs and their re-checks come before new revision.`, href: r.task.href, minutes: 45, status: 'on_calendar', date: r.task.date }
      : { key: 'fix', kind: 'fix', title: `Plan ${Math.min(i.openRepairs, 2)} targeted fix${Math.min(i.openRepairs, 2) === 1 ? '' : 'es'}`, why: `${i.openRepairs} concept${i.openRepairs === 1 ? '' : 's'} showed a gap and no repair is on your calendar yet. Review the proposal; nothing is added until you confirm it.`, href: r?.proposalHref ?? '/app/tests', minutes: 45, status: r?.proposalHref ? 'proposal' : 'not_planned' })
  }
  for (const r of i.revisionNext.slice(0, week ? 2 : 1)) items.push(!r.task && !i.reviewBeforeExam
    ? { key: `maintenance-${r.href}`, kind: 'maintenance', title: `Keep ${r.name} fresh`, why: `${r.why || 'Covered material that has not been revisited recently.'} Not on your calendar, and this week's review does not come before your exam: add a session in Calendar if you want it.`, href: '/app/calendar', minutes: 30, status: 'not_planned' }
    : r.task
    ? { key: `maintenance-${r.href}`, kind: 'maintenance', title: `Keep ${r.name} fresh`, why: `${r.why || 'Covered material that has not been revisited recently.'} It is already on your calendar.`, href: r.task.href, minutes: 30, status: 'on_calendar', date: r.task.date }
    : { key: `maintenance-${r.href}`, kind: 'maintenance', title: `Keep ${r.name} fresh`, why: `${r.why || 'Covered material that has not been revisited recently.'} Not on your calendar yet: it is offered in your next weekly review, where you accept or change it.`, href: '/app/review-week', minutes: 30, status: 'proposal' })
  if (i.openRepairs === 0 && !i.debriefHref) items.push({ key: 'check', kind: 'check', title: 'Take a check on something you feel unsure about', why: 'With no open repair, a selected check is how you find what is still shaky.', href: '/app/tests', minutes: 30 })
  if (week) items.push(...LOGISTICS(i.daysToExam))
  if (i.psm !== 'done') items.push({ key: 'psm', kind: 'logistics', title: 'Practical Skills Module: check its status', why: 'CFA Institute requires the Practical Skills Module before results are released. This is an administrative reminder; PrepPlan does not teach it. You can ignore it if it is already done.', href: '/app/exam', minutes: 5 })
  // A mock the student already booked stays visible however close the exam is; only a NEW rehearsal has to earn its place.
  const booked: StretchItem[] = []
  if (i.rehearsal) booked.push({ key: 'rehearsal', kind: 'rehearsal', title: i.rehearsal.reserved ? 'Take your rehearsal' : 'Prepare your rehearsal', why: `Two timed sessions, planned for ${i.rehearsal.date}.${week && (i.daysToExam ?? 99) < 4 ? ' This is very close to your exam, with little time to debrief it: move or remove it in Calendar if you would rather not.' : ''}`, href: i.rehearsal.href, minutes: 2 * MOCK_MINUTES, status: 'on_calendar', date: i.rehearsal.date })
  else {
    const day = rehearsalDay(i.free)
    if (!day) waits.push({ title: 'A new full rehearsal', reason: 'No day before your exam holds both timed sessions with time afterwards to debrief and follow up.' })
    else if (week) waits.push({ title: 'A new full rehearsal', reason: 'Not proposed in the final week: the time left goes to what you already know needs work.' })
    else items.push({ key: 'plan-rehearsal', kind: 'rehearsal', title: 'Decide on a full rehearsal', why: `Both sessions fit on ${day}, with time after it to debrief and follow up. The Roadmap says whether to take it now. If PrepPlan cannot serve one, record an external mock in Calendar; it stays your own report.`, href: '/app/curriculum?view=roadmap', minutes: 5 })
  }
  if (i.externalMockSoon) booked.push({ key: 'external', kind: 'check', title: i.externalMockSoon.title, why: 'An external mock you planned. Record what happened afterwards; it stays your own report.', href: i.externalMockSoon.href, minutes: 0, status: 'on_calendar', date: i.externalMockSoon.date })

  items.sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind))
  // Capacity: new study must fit a real free stretch before the exam, in priority order. Accepted work already holds its time; logistics are errands.
  const needsTime = items.filter(x => x.status !== 'on_calendar' && !['logistics', 'rehearsal'].includes(x.kind))
  const fit = forecastBeforeRunway(i.free.week, [], needsTime.map(x => ({ name: x.key, href: x.href, minutes: x.minutes })), { maxSitting: i.free.maxSitting, minSitting: Math.min(30, i.free.maxSitting), dailyNewMinutes: Number.MAX_SAFE_INTEGER })
  const unfit = new Set(fit.waiting.map(w => w.name))
  for (const x of needsTime) if (unfit.has(x.key)) waits.push({ title: x.title, reason: `No ${x.minutes} minutes are free in the next seven days before your exam, after your commitments and the work already on your calendar.` })
  const kept = items.filter(x => !unfit.has(x.key))
  const cap = Math.max(0, (week ? 5 : 6) - booked.length)
  while (kept.length > cap) { const x = kept.pop()!; waits.push({ title: x.title, reason: 'Kept short on purpose: the final stretch is about doing less, better.' }) }
  if (i.pastExamWork) waits.push({ title: `${i.pastExamWork} session${i.pastExamWork === 1 ? '' : 's'} dated on or after your exam`, reason: 'They stay in Calendar and are not moved for you. Move any you still want to an earlier day.' })
  const noRoom = !i.free.week.some(d => d.gaps.some(g => g.end - g.start >= Math.min(30, i.free.maxSitting)))
  return {
    headline: week ? 'Your final week' : 'Final preparation',
    items: [...kept, ...booked].sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind)), waits,
    note: noRoom ? 'You have no free study time before your exam beyond what is already on your calendar, so nothing new is proposed.'
      : week ? 'Manageable review, selected checks and exam logistics. What waits is listed, with the reason.' : 'A balance of maintenance, targeted fixes, a rehearsal and its debrief. You choose the trade-offs.',
  }
}
