/**
 * The other commands that propose time TODAY and are confirmed later (current-week plan, mock-report recovery, class log, class-change recovery),
 * against the database clock on the isolated local stack: a review read for two minutes saves; once the proposed time has passed it is refused with
 * nothing written, and preparing again gives one that saves. Owned students, deleted by id. The weekly review has weekly-review-fit-db-test.ts.
 *   (set -a; . /tmp/claude-501/stack/run/stack.env; set +a; npx tsx scripts/today-planning-fit-db-test.ts)
 * Previews take their own instant ("prepared N minutes ago"); every confirmation reads the real clock.
 */
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { addDays, todayInZone, utcToZonedParts, weekdayOf, zonedTimeToUtc } from '../src/lib/planning/studyWeek'
import { studyDayZone } from './lib/studyDayZone'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new globalThis.URL(URL).origin)) throw new Error('Local stack only: source its stack.env.')
const admin = createClient(URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)

async function main() {
  const { saveExam, saveRoute, savePosition, saveWeek } = await import('../src/lib/onboarding/service')
  const { generatePreview } = await import('../src/lib/onboarding/previewService')
  const currentWeek = await import('../src/lib/planning/currentWeek/service')
  const { saveReport } = await import('../src/lib/mocks/reportService')
  const mock = await import('../src/lib/mocks/recovery')
  const classLog = await import('../src/lib/planning/classlog/service')
  const classRecovery = await import('../src/lib/planning/classRecovery')
  const owned: string[] = []
  const zone = studyDayZone()
  const nowMinute = () => utcToZonedParts(new Date(), zone).minutesOfDay

  /** A student with an accepted, now EMPTY, week that began yesterday, whose only study time left today ends `left` minutes from now. */
  const student = async (left: number) => {
    const email = `integ+tfit${Date.now()}${owned.length}@example.com`, password = `Pw-${randomUUID()}`
    const made = await admin.auth.admin.createUser({ email, password, email_confirm: true })
    const id = made.data.user!.id; owned.push(id)
    await admin.from('profiles').upsert({ id, onboarding_status: 'not_started' }).throwOnError()
    const { data: w } = await admin.from('exam_windows').select('id').eq('year', 2027).order('window_opens', { ascending: false }).limit(1).single()
    await saveExam(id, { examWindowId: w!.id, registered: false, examDate: null, timezone: zone })
    await saveRoute(id, { prepMode: 'self_study', classPattern: 'none', recurringClasses: [], nextClass: null })
    await savePosition(id, { stage: 'starting_fresh', topicExposure: {} })
    await saveWeek(id, { availabilityMode: 'windows', windows: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startTime: '00:00', endTime: '23:59' })), commitments: [], maxSessionMinutes: 30 })
    const me = createClient(URL, ANON, { auth: { persistSession: false } })
    await me.auth.signInWithPassword({ email, password })
    const first = await generatePreview(id, { now: new Date() })
    const ok = await me.rpc('accept_onboarding_preview', { p_draft_id: first.draftId, p_expected_revision: first.revision })
    if (ok.error) throw new Error(ok.error.message)
    const today = todayInZone(zone)
    const cycle = (await admin.from('planning_cycles').update({ starts_at_local: addDays(today, -1), ends_at_local: addDays(today, 5) }).eq('user_id', id).eq('status', 'active').select('id').single().throwOnError()).data!
    await admin.from('plan_blocks').delete().eq('user_id', id).throwOnError()
    await admin.from('availability_windows').delete().eq('user_id', id).throwOnError()
    await admin.from('availability_windows').insert({ user_id: id, weekday: weekdayOf(today), start_time: '00:00', end_time: clock(nowMinute() + left), status: 'active' }).throwOnError()
    const blocks = async () => (await admin.from('plan_blocks').select('id, local_date, starts_at, duration_minutes, revision').eq('user_id', id).order('id').throwOnError()).data!
    return { id, me, today, cycle: cycle.id as string, blocks }
  }
  const section = async (name: string, body: () => Promise<void>) => { console.log(`\n${name}`); try { await body() } catch (e) { failed++; console.log(`  ✗ stopped: ${(e as Error).message.slice(0, 300)}`) } }

  try {
    console.log(`Today-planning confirmations (zone ${zone}, today ${todayInZone(zone)})`)

    await section('Current-week plan', async () => {
      const prepare = async (s: Awaited<ReturnType<typeof student>>, minutes: number) => (await currentWeek.getOrCreateCurrentWeekProposal(s.id, ago(minutes))).draft
      const accept = (s: Awaited<ReturnType<typeof student>>, d: { draftId: string; revision: number }) => s.me.rpc('accept_current_week_plan', { p_draft_id: d.draftId, p_expected_revision: d.revision })
      const calm = await student(59)
      const d = await prepare(calm, 2)
      check('a proposal that uses today is prepared', !!d && d.tasks.some(t => t.local_date === calm.today), JSON.stringify(d?.tasks.map(t => [t.local_date, t.duration])))
      const saved = await accept(calm, d!)
      check('read for two minutes, it saves', !saved.error && (await calm.blocks()).length > 0, saved.error?.message)
      const slow = await student(20)
      const old = await prepare(slow, 60)
      const late = old ? await accept(slow, old) : null
      check('once its time has passed it is refused', !!late?.error && (await slow.blocks()).length === 0, late?.error?.message ?? 'accepted or no draft')
      const fresh = await prepare(slow, 0)
      check('preparing again does not hand back the refused proposal', !fresh || fresh.draftId !== old!.draftId)
      if (fresh) check('and the new one saves', !(await accept(slow, fresh)).error)
    })

    await section('Mock-report recovery', async () => {
      const setup = async (left: number) => {
        const s = await student(left)
        const report = (await saveReport(s.id, { action: 'create', key: randomUUID(), input: { takenOn: addDays(s.today, -3), scope: 'full', scale: 'percent', score: 48, provider: 'P', topics: [], difficulties: ['ran_out_of_time'], notes: null } })).report
        const readings = (await admin.from('curriculum_readings').select('id').eq('is_active', true).eq('structure_pending', false).order('sequence').limit(2).throwOnError()).data!
        const selection = { items: readings.map(r => ({ key: `review:${r.id}`, kind: 'review' as const, readingId: r.id as string, minutes: 30 })) }
        const preview = async (minutes: number) => { const p = await mock.previewRecovery(s.id, report, selection, ago(minutes)); if (!p.ok) throw new Error(p.message); return p }
        const accept = async (fingerprint: string) => { try { await mock.acceptRecovery(s.id, report, { key: randomUUID(), selection, fingerprint }); return null } catch (e) { return (e as Error).message } }
        return { ...s, preview, accept }
      }
      const calm = await setup(59)
      const p = await calm.preview(2)
      check('a plan that uses today is previewed', p.placed.some(t => t.date === calm.today), JSON.stringify(p.placed.map(t => [t.date, t.minutes])))
      const saved = await calm.accept(p.fingerprint)
      check('read for two minutes, it saves', saved === null && (await calm.blocks()).length === p.placed.length, saved ?? '')
      const slow = await setup(35)
      const old = await slow.preview(60)
      const late = await slow.accept(old.fingerprint)
      check('once its time has passed it is refused with nothing written', old.placed.length > 0 && late !== null && (await slow.blocks()).length === 0, late ?? 'accepted')
      const fresh = await slow.preview(0)
      if (fresh.placed.length) check('previewing again saves', (await slow.accept(fresh.fingerprint)) === null)
      else check('previewing again says what no longer fits', fresh.remainder.length > 0)
    })

    await section('Class log', async () => {
      const setup = async (left: number) => {
        const s = await student(left)
        await admin.from('calendar_commitments').insert({ user_id: s.id, label: 'Class', kind: 'class', recurrence: 'weekly', weekdays: [weekdayOf(addDays(s.today, -1))], start_time: '06:00', end_time: '07:00', starts_at: new Date().toISOString(), ends_at: new Date().toISOString(), starts_on: addDays(s.today, -14), is_protected: true, status: 'active', source: 'student' }).throwOnError()
        await admin.from('profiles').update({ prep_mode: 'instructor_led', class_pattern: 'fixed' }).eq('id', s.id).throwOnError()
        const outcomes = (await admin.from('reading_los').select('id').order('reading_id').order('sequence').limit(2).throwOnError()).data!
        const input = { classDate: addDays(s.today, -1), kind: 'covered' as const, occurrenceKey: `manual:${randomUUID()}`, items: outcomes.map(o => ({ outcomeId: o.id as string, extent: 'full' as const })) }
        const preview = async (minutes: number) => { const p = await classLog.previewClassLog(s.id, input, ago(minutes)); if (!p.ok) throw new Error(p.message); return p }
        const confirm = (fingerprint: string) => classLog.confirmClassLog(s.me, s.id, { ...input, idempotencyKey: randomUUID(), fingerprint })
        return { ...s, preview, confirm }
      }
      const calm = await setup(59)
      const p = await calm.preview(2)
      check('a log that plans follow-up today is previewed', p.tasks.some(t => t.date === calm.today), JSON.stringify(p.tasks.map(t => [t.date, t.minutes])))
      const saved = await calm.confirm(p.fingerprint)
      check('read for two minutes, it saves', saved.ok && (await calm.blocks()).length === p.tasks.length, saved.ok ? '' : saved.message)
      const slow = await setup(35)
      const old = await slow.preview(60)
      const late = await slow.confirm(old.fingerprint)
      check('once its time has passed it is refused with nothing written', old.tasks.some(t => t.date === slow.today) && !late.ok && (await slow.blocks()).length === 0, late.ok ? 'accepted' : late.message)
      check('previewing again saves', (await slow.confirm((await slow.preview(0)).fingerprint)).ok)
    })

    await section('Class-change recovery', async () => {
      const setup = async () => {
        const s = await student(180)
        const now = nowMinute(), at = (m: number) => zonedTimeToUtc(s.today, clock(m), zone).toISOString()
        const cls = (await admin.from('calendar_commitments').insert({ user_id: s.id, label: 'Class', kind: 'class', recurrence: 'none', starts_at: at(now + 40), ends_at: at(now + 70), is_protected: true, status: 'active', source: 'student' }).select('id').single().throwOnError()).data!
        const task = `tfit-${randomUUID()}`
        await admin.from('plan_blocks').insert({ id: task, user_id: s.id, cycle_id: s.cycle, title: 'Overlapped study', detail: '', task_type: 'review', origin: 'student', priority: 'core', placement: 'timed', execution: 'not_started', local_date: s.today, day: s.today, starts_at: at(now + 45), duration_minutes: 30, duration: '30' }).throwOnError()
        const change = `tfit-change-${randomUUID()}`
        await admin.from('checkpoint_commands').insert({ user_id: s.id, key: change, command: 'class_change', payload_hash: 'x', receipt: { ok: true, commitmentId: cls.id } }).throwOnError()
        const prepare = async (minutes: number) => (await classRecovery.getOrCreateClassRecovery(s.id, change, ago(minutes))).draft
        const accept = (d: { draftId: string; revision: number }) => s.me.rpc('accept_class_recovery', { p_draft_id: d.draftId, p_expected_revision: d.revision, p_choices: {} })
        const startOf = async () => Date.parse((await admin.from('plan_blocks').select('starts_at').eq('id', task).single().throwOnError()).data!.starts_at)
        return { ...s, prepare, accept, startOf, task }
      }
      const calm = await setup()
      const d = await calm.prepare(2)
      const move = d?.moves.find(m => m.task_id === calm.task)
      check('the overlapped task is proposed a new start today', move?.to_date === calm.today && !!move.to_starts, JSON.stringify(d?.moves))
      const saved = await calm.accept(d!)
      check('read for two minutes, it saves with a start still ahead', !saved.error && (await calm.startOf()) > Date.now(), saved.error?.message ?? new Date(await calm.startOf()).toISOString())
      const slow = await setup()
      const old = await slow.prepare(60)
      const before = await slow.startOf()
      const late = await slow.accept(old!)
      check('once its start has passed it is refused with nothing moved', !!late.error && (await slow.startOf()) === before, late.error?.message ?? `accepted a start of ${new Date(await slow.startOf()).toISOString()}`)
      const fresh = await slow.prepare(0)
      check('preparing again does not hand back the passed proposal', !!fresh && fresh.draftId !== old!.draftId)
      if (fresh && !(await slow.startOf() !== before)) check('and the new one saves a start still ahead', !(await slow.accept(fresh)).error && (await slow.startOf()) > Date.now())
    })
  } finally {
    for (const id of owned) { const { error } = await admin.auth.admin.deleteUser(id); if (error) console.log(`  cleanup failed for ${id}: ${error.message}`) }
    console.log(`  removed ${owned.length} owned students`)
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
