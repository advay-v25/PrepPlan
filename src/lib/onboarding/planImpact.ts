import { createAdminClient } from '../supabase/admin'
import { getStudyWeekContext, resolveConfiguredWeek, weekFromCycle, type ClassSeries } from '../planning/schedule'
import { dailyFreeRanges, freeRangesFrom, type CapacityInputs } from '../planning/pulse/capacity'
import { allFitWhole, busyFromTimed, gapsFromRanges, type Gap } from '../planning/pulse/gaps'
import { todayInZone, weekdayOf, type StudyWeek, type Weekday } from '../planning/studyWeek'

/**
 * What changes for the days ahead when a completed student edits their setup.
 *
 * This is deliberately not a rewrite of anything: it only reads. It never touches `plan_blocks`, the active
 * roadmap or any cycle — editing setup must never rewrite committed history (the onboarding spec is explicit
 * about this), so the "impact" is informational, shown once, and acted on afterwards through Calendar's own
 * redistribution the normal way. It also only looks ahead: today and later, never the past.
 */
export type PlanImpact = {
  cycleChanged: boolean
  before: { start: string; end: string; paperDay: Weekday }
  after: { start: string; end: string; paperDay: Weekday }
  /** Sum, over today..cycle end, of (new daily capacity − old daily capacity), in minutes. Negative = less room. */
  capacityDeltaMinutes: number
  /** Days, among those still ahead, where what is already scheduled no longer fits the new capacity. */
  overflowDays: { date: string; scheduledMinutes: number; newCapacityMinutes: number; /** The accepted sessions on that day, by name, so the student knows what needs a choice. */ sessions: string[] }[]
  /** Open sessions dated on or after the booked exam date this save changed to, e.g. after bringing the exam forward. */
  afterExam: { count: number; examDate: string; sessions: string[] } | null
  /** Open sessions longer than a sitting limit this save lowered. They stay as they are until the student chooses. */
  overSitting: { limit: number; sessions: string[] } | null
}
/** The planning inputs a not-yet-saved command would leave, as `preview_setup_change` returns them. */
export type PreviewState = CapacityInputs & { profile: { timezone: string | null; class_pattern: string | null; exam_date: string | null; max_session_minutes: number | null } }

type Scheduled = { minutes: number; flexible: number[]; timed: Gap[]; sessions: string[] }

type Snapshot = {
  today: string
  week: { start: string; end: string; paperDay: Weekday; days: string[] }
  timezone: string
  capacityByDate: Record<string, number>
  /** The same days as real contiguous free intervals: a total cannot say whether a sitting still fits. */
  gapsByDate: Record<string, Gap[]>
}

function snapshotFrom(week: StudyWeek, today: string, rangesFor: (date: string) => { start: string; end: string }[]): Snapshot {
  const days = week.days.filter(d => d >= today)
  const capacityByDate: Record<string, number> = {}
  const gapsByDate: Record<string, Gap[]> = {}
  for (const d of days) {
    const gaps = gapsFromRanges(rangesFor(d))
    gapsByDate[d] = gaps; capacityByDate[d] = gaps.reduce((n, g) => n + g.end - g.start, 0)
  }
  return { today, week: { start: week.startDate, end: week.endDate, paperDay: week.anchorDay, days }, timezone: week.timezone, capacityByDate, gapsByDate }
}

/** Everything needed for a before/after comparison, from live data at the moment it is called. */
async function snapshot(userId: string): Promise<Snapshot> {
  const ctx = await getStudyWeekContext(userId)
  const ranges: Record<string, { start: string; end: string }[]> = {}
  for (const d of ctx.week.days.filter(d => d >= ctx.today)) ranges[d] = await dailyFreeRanges(userId, weekdayOf(d), d, ctx.timezone)
  return snapshotFrom(ctx.week, ctx.today, d => ranges[d])
}

/** The same comparison point for setup that is NOT saved: the accepted cycle keeps its dates, exactly as getStudyWeekContext treats it. */
async function snapshotOfPreview(userId: string, state: PreviewState, now = new Date()): Promise<Snapshot> {
  const active = await createAdminClient().from('planning_cycles').select('starts_at_local, ends_at_local, timezone').eq('user_id', userId).eq('status', 'active').maybeSingle().throwOnError()
  const timezone = state.profile.timezone || 'UTC'
  const commitments = state.commitments as any[]
  const series = commitments.filter(c => c.kind === 'class' && c.recurrence === 'weekly') as ClassSeries[]
  const nextClass = commitments.filter(c => c.kind === 'class' && c.recurrence === 'none' && c.defines_cycle && Date.parse(c.starts_at) > now.getTime())
    .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))[0]
  const resolved = resolveConfiguredWeek(series, nextClass?.starts_at ?? null, timezone, todayInZone(timezone, now), now)
  const week = active.data ? weekFromCycle(active.data as any, resolved, !!state.profile.class_pattern && state.profile.class_pattern !== 'none') : resolved
  const inputs: CapacityInputs = { windows: state.windows, commitments: commitments.filter(c => c.is_protected), exceptions: state.exceptions, mocks: state.mocks }
  return snapshotFrom(week, todayInZone(week.timezone, now), d => freeRangesFrom(inputs, weekdayOf(d), d, week.timezone))
}

/** Minutes already scheduled (not completed or skipped) on each of today's-remaining days in the given week. */
async function scheduledMinutesByDate(userId: string, dates: string[], timezone = 'UTC'): Promise<Record<string, Scheduled>> {
  if (dates.length === 0) return {}
  const admin = createAdminClient()
  const { data, error } = await admin.from('plan_blocks')
    .select('title, local_date, duration_minutes, execution, placement, starts_at')
    .eq('user_id', userId).in('local_date', dates).is('cancelled_at', null).is('learning_activity_id', null)
    .not('execution', 'in', '(completed,skipped,deferred,cancelled)')
  if (error) throw new Error(`scheduled minutes unreadable: ${error.message}`)   // never an authoritative "nothing scheduled"
  const out: Record<string, Scheduled> = {}
  for (const d of dates) out[d] = { minutes: 0, flexible: [], timed: [], sessions: [] }
  const timedRows: { local_date: string; starts_at: string; duration_minutes: number }[] = []
  for (const row of data ?? []) {
    if (row.execution === 'completed' || row.execution === 'skipped') continue
    const d = row.local_date as string
    if (!(d in out)) continue
    const m = Number(row.duration_minutes ?? 0)
    out[d].minutes += m
    out[d].sessions.push(String(row.title ?? 'Study session'))
    if (row.placement === 'timed' && row.starts_at) timedRows.push({ local_date: d, starts_at: row.starts_at as string, duration_minutes: m })
    else out[d].flexible.push(m)
  }
  const busy = busyFromTimed(timedRows, timezone)
  for (const d of dates) out[d].timed = busy[d] ?? []
  return out
}

type Setup = { exam_date: string | null; max_session_minutes: number | null }

/** Accepted work the change leaves for the student to decide about: after a moved exam date, or longer than a lowered sitting. Nothing is moved. */
async function workNeedingChoice(userId: string, previous: Setup, next: Setup, today: string): Promise<Pick<PlanImpact, 'afterExam' | 'overSitting'>> {
  const examDate = next.exam_date && next.exam_date !== previous.exam_date ? next.exam_date : null
  const limit = next.max_session_minutes && previous.max_session_minutes && next.max_session_minutes < previous.max_session_minutes ? next.max_session_minutes : null
  if (!examDate && !limit) return { afterExam: null, overSitting: null }
  const { data } = await createAdminClient().from('plan_blocks').select('title, local_date, duration_minutes').eq('user_id', userId).is('cancelled_at', null).is('learning_activity_id', null)
    .in('execution', ['not_started', 'in_progress']).gte('local_date', today).order('local_date').order('title').order('id').throwOnError()
  const named = (rows: NonNullable<typeof data>) => rows.map(r => `${r.local_date} ${r.title ?? 'Study session'} (${r.duration_minutes} min)`)
  const after = examDate ? (data ?? []).filter(r => (r.local_date as string) >= examDate) : []
  const over = limit ? (data ?? []).filter(r => Number(r.duration_minutes) > limit) : []
  return {
    afterExam: after.length ? { count: after.length, examDate: examDate!, sessions: named(after) } : null,
    overSitting: over.length ? { limit: limit!, sessions: named(over) } : null,
  }
}

function diff(before: Snapshot, after: Snapshot, scheduled: Record<string, Scheduled>): Omit<PlanImpact, 'afterExam' | 'overSitting'> {
  const cycleChanged = before.week.start !== after.week.start || before.week.end !== after.week.end || before.week.paperDay !== after.week.paperDay
  let capacityDeltaMinutes = 0
  const overflowDays: PlanImpact['overflowDays'] = []
  for (const d of after.week.days) {
    const oldCap = before.capacityByDate[d] ?? 0
    const newCap = after.capacityByDate[d] ?? 0
    capacityDeltaMinutes += newCap - oldCap
    const s = scheduled[d] ?? { minutes: 0, flexible: [], timed: [], sessions: [] }
    // Over the total, or the total is enough but no single gap holds a sitting whole: either way it no longer fits.
    if (s.minutes > newCap || !allFitWhole(after.gapsByDate[d] ?? [], s.timed, s.flexible)) overflowDays.push({ date: d, scheduledMinutes: s.minutes, newCapacityMinutes: newCap, sessions: s.sessions })
  }
  return {
    cycleChanged,
    before: { start: before.week.start, end: before.week.end, paperDay: before.week.paperDay },
    after: { start: after.week.start, end: after.week.end, paperDay: after.week.paperDay },
    capacityDeltaMinutes,
    overflowDays,
  }
}

/**
 * Runs `save` (an onboarding step's own save function) and reports its effect on the days ahead. Read-only
 * around a write it does not control: it snapshots before, lets `save` do its normal atomic write, then
 * snapshots after and diffs. Only meaningful for a student who already has committed days ahead — a student
 * still completing onboarding for the first time has nothing yet to impact.
 */
/** `{ unavailable: true }`: the setup COMMITTED but its impact could not be read afterwards. That is "saved, impact unavailable", never a failed save. */
export type ImpactUnavailable = { unavailable: true }
/** An accepted week with nothing planned has no committed days for a change to disturb: saving study times is just setup, and the student goes straight back to Calendar. */
const plannedBlocks = (userId: string) => createAdminClient().from('plan_blocks').select('id', { count: 'exact', head: true }).eq('user_id', userId).is('cancelled_at', null).is('learning_activity_id', null).neq('execution', 'cancelled')

/**
 * What a save WOULD do, before it is made. `command` runs the real save inside `preview_setup_change`, which rolls it back, and returns the inputs it
 * would have left. Writes nothing. Null: there is nothing accepted for a change to affect (or the command gave no state, e.g. it refused).
 */
export async function previewPlanImpact(userId: string, command: () => Promise<PreviewState | null>): Promise<PlanImpact | null> {
  const profile = (await createAdminClient().from('profiles').select('onboarding_status, exam_date, max_session_minutes').eq('id', userId).maybeSingle().throwOnError()).data
  if (profile?.onboarding_status !== 'complete') return null
  const planned = await plannedBlocks(userId).throwOnError()
  if (planned.count === 0) return null
  const before = await snapshot(userId)
  const state = await command()
  if (!state) return null
  const after = await snapshotOfPreview(userId, state)
  const scheduled = await scheduledMinutesByDate(userId, after.week.days, after.timezone)
  return { ...diff(before, after, scheduled), ...await workNeedingChoice(userId, profile as Setup, state.profile, after.today) }
}

export async function saveWithPlanImpact(userId: string, save: () => Promise<void>, receipt: { version?: number } = {}): Promise<PlanImpact | ImpactUnavailable | null> {
  const admin = createAdminClient()
  const version = async () => { const r = await admin.from('profiles').select('onboarding_context_version').eq('id', userId).maybeSingle(); if (r.error) throw new Error(r.error.message); return Number(r.data?.onboarding_context_version ?? NaN) }
  const { data: profile, error: profileError } = await admin.from('profiles').select('onboarding_status, exam_date, max_session_minutes').eq('id', userId).maybeSingle()
  if (profileError) { await save(); return { unavailable: true } }
  if (profile?.onboarding_status !== 'complete') { await save(); return null }
  const planned = await plannedBlocks(userId)
  if (!planned.error && planned.count === 0) { await save(); return null }

  // The comparison is BOUND to this save's version: the before-snapshot must belong to the version just before the commit, and the after-snapshot to the committed one.
  // Another edit in between (before the commit or after it) makes this save's "impact" someone else's, so it is reported unavailable rather than misattributed.
  let before: Snapshot | null = null, v0 = NaN
  try { if (!planned.error && planned.count !== null) { v0 = await version(); before = await snapshot(userId) } } catch (e) { console.error('[setup] impact read before save failed', (e as Error).message); before = null }
  await save()
  try {
    if (!before) return { unavailable: true }
    const committed = receipt.version
    if (committed === undefined || v0 !== committed - 1) return { unavailable: true }   // an edit landed between the read and this commit
    const after = await snapshot(userId)
    const scheduled = await scheduledMinutesByDate(userId, after.week.days, after.timezone)
    const now = await admin.from('profiles').select('exam_date, max_session_minutes').eq('id', userId).maybeSingle().throwOnError()
    const choices = await workNeedingChoice(userId, profile as Setup, now.data as Setup, after.today)
    if ((await version()) !== committed) return { unavailable: true }                    // an edit landed after this commit
    return { ...diff(before, after, scheduled), ...choices }
  } catch (e) { console.error('[setup] impact read after commit failed', (e as Error).message); return { unavailable: true } }
}
