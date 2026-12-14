/**
 * Weekly review acceptance against the database clock, on the isolated local stack: an unchanged review saves once after reading time,
 * a real change or elapsed time is refused with nothing written, and a retry returns the first receipt. Owned students, deleted by id.
 *   (set -a; . /tmp/claude-501/stack/run/stack.env; set +a; npx tsx scripts/weekly-review-fit-db-test.ts)
 * Previews take their own instant ("prepared N minutes ago"); acceptance reads the database clock.
 */
import { createClient } from '@supabase/supabase-js'
import { todayInZone, utcToZonedParts, weekdayOf } from '../src/lib/planning/studyWeek'
import { shiftStudentTimeline } from './lib/timeFixture'
import { studyDayZone } from './lib/studyDayZone'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new globalThis.URL(URL).origin)) throw new Error('Local stack only: source its stack.env.')
const admin = createClient(URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
async function main() {
  const { saveExam, saveRoute, savePosition, saveWeek } = await import('../src/lib/onboarding/service')
  const { generatePreview } = await import('../src/lib/onboarding/previewService')
  const review = await import('../src/lib/planning/weeklyReview/service')
  const owned: string[] = []
  const zone = studyDayZone()
  /** A student whose accepted week is now one week old, with only `left` minutes of study time remaining today. */
  const student = async (left: number) => {
    const email = `integ+wfit${Date.now()}${owned.length}@example.com`, password = `Pw-${crypto.randomUUID()}`
    const made = await admin.auth.admin.createUser({ email, password, email_confirm: true })
    const id = made.data.user!.id; owned.push(id)
    await admin.from('profiles').upsert({ id, onboarding_status: 'not_started' }).throwOnError()
    const { data: w } = await admin.from('exam_windows').select('id').eq('year', 2027).order('window_opens', { ascending: false }).limit(1).single()
    await saveExam(id, { examWindowId: w!.id, registered: false, examDate: null, timezone: zone })
    await saveRoute(id, { prepMode: 'self_study', classPattern: 'none', recurringClasses: [], nextClass: null })
    await savePosition(id, { stage: 'starting_fresh', topicExposure: {} })
    await saveWeek(id, { availabilityMode: 'windows', windows: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startTime: '00:00', endTime: '23:59' })), commitments: [], maxSessionMinutes: 45 })
    const me = createClient(URL, ANON, { auth: { persistSession: false } })
    await me.auth.signInWithPassword({ email, password })
    const first = await generatePreview(id, { now: new Date() })
    const draft = (await admin.from('plan_drafts').select('revision').eq('id', first.draftId).single().throwOnError()).data!
    const ok = await me.rpc('accept_onboarding_preview', { p_draft_id: first.draftId, p_expected_revision: draft.revision })
    if (ok.error) throw new Error(ok.error.message)
    await shiftStudentTimeline(id, 1, owned)
    // The only time left in the new week: today, ending `left` minutes from now.
    const today = todayInZone(zone), end = utcToZonedParts(new Date(), zone).minutesOfDay + left
    await admin.from('availability_windows').delete().eq('user_id', id).throwOnError()
    await saveWindow(id, weekdayOf(today), clock(end))
    const state = await review.getWeeklyReviewState(id, new Date())
    if (state.status !== 'active') throw new Error('no open week')
    const choices = Object.fromEntries(state.dueTasks.map(t => [t.id, { happened: 'not_done', next: 'continue' }]))
    const preview = (minutesAgo: number) => review.previewWeeklyTransition(id, { cycleId: state.cycle.id, choices, acknowledgeNoPaper: true }, new Date(Date.now() - minutesAgo * 60_000))
    const accept = (draftId: string) => review.acceptWeeklyTransition(me, draftId)
    const written = async () => ({
      cycles: (await admin.from('planning_cycles').select('id').eq('user_id', id).throwOnError()).data!.length,
      tasks: (await admin.from('plan_blocks').select('id, revision, execution').eq('user_id', id).order('id').throwOnError()).data!,
      reviews: (await admin.from('weekly_reviews').select('id').eq('user_id', id).throwOnError()).data!.length,
    })
    return { id, today, owedMinutes: state.dueTasks.reduce((n, t) => n + t.durationMinutes, 0), choices, preview, accept, written }
  }
  const saveWindow = (id: string, weekday: number, end: string) => admin.from('availability_windows').insert({ user_id: id, weekday, start_time: '00:00', end_time: end, status: 'active' }).throwOnError()

  try {
    console.log(`\nWeekly review acceptance (zone ${zone}, today ${todayInZone(zone)})`)

    const calm = await student(60)
    const p = await calm.preview(2)
    if (!p.ok) throw new Error(p.message)
    check('the fixture is tight: more is owed than today can hold', calm.owedMinutes > 62, String(calm.owedMinutes))
    const saved = await calm.accept(p.draftId)
    check('an unchanged review read for two minutes saves', saved.ok && !saved.alreadyClosed, saved.ok ? '' : `${saved.code}: ${saved.message}`)
    const after = await calm.written()
    check('it saved once: two weeks, one review', after.cycles === 2 && after.reviews === 1, JSON.stringify({ cycles: after.cycles, reviews: after.reviews }))
    const replay = await calm.accept(p.draftId)
    check('a retry after a lost reply returns the first receipt', replay.ok && replay.alreadyClosed && saved.ok && replay.nextCycleId === saved.nextCycleId, JSON.stringify(replay))
    check('the retry added no second continuation', JSON.stringify(await calm.written()) === JSON.stringify(after))

    const slow = await student(5)
    const old = await slow.preview(90)
    if (!old.ok) throw new Error(old.message)
    const planned = old.continuing.flatMap<{ date: string | null }>(c => c.sittings ?? [c.placement]).filter(x => x.date === slow.today).length
    const before = await slow.written()
    const late = await slow.accept(old.draftId)
    check('time that has passed is refused', planned > 0 && !late.ok && late.code === 'stale', `${planned} planned today; ${JSON.stringify(late)}`)
    check('the refusal says time has passed, not that the week changed', !late.ok && /time/i.test(late.message) && !/week changed/i.test(late.message), late.ok ? '' : late.message)
    check('nothing was written', JSON.stringify(await slow.written()) === JSON.stringify(before))
    const again = await slow.preview(0)
    check('the same answers preview again', again.ok, again.ok ? '' : again.message)
    if (again.ok) check('and that preview saves', (await slow.accept(again.draftId)).ok)

    const moved = await student(120)
    const held = await moved.preview(0)
    if (!held.ok) throw new Error(held.message)
    await admin.from('calendar_commitments').insert({ user_id: moved.id, label: 'New booking', kind: 'work', recurrence: 'none', starts_at: new Date(Date.now() + 86_400_000).toISOString(), ends_at: new Date(Date.now() + 90_000_000).toISOString(), is_protected: true, status: 'active', source: 'student' }).throwOnError()
    const was = await moved.written()
    const changed = await moved.accept(held.draftId)
    check('a real change is refused as a change', !changed.ok && changed.code === 'stale' && /week changed/i.test(changed.message), JSON.stringify(changed))
    check('nothing was written', JSON.stringify(await moved.written()) === JSON.stringify(was))
    const fresh = await moved.preview(0)
    check('the same answers preview again and save', fresh.ok && (await moved.accept(fresh.draftId)).ok)
  } catch (e) { failed++; console.log(`  ✗ stopped: ${(e as Error).message}`) } finally {
    for (const id of owned) { const { error } = await admin.auth.admin.deleteUser(id); if (error) console.log(`  cleanup failed for ${id}: ${error.message}`) }
    console.log(`  removed ${owned.length} owned students`)
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
