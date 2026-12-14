/**
 * Saturday rollover on the isolated local stack (owner decision, 7 Dec 2026): a self-study student who closes their week early on a Saturday
 * is offered, and saves, the next full Monday-Sunday week. Never a Sunday-only cycle, never a week with a day missing.
 *   (set -a; . /tmp/claude-501/p8c/run/stack.env; set +a; npx tsx scripts/saturday-rollover-test.ts)
 * The review is read at an instant inside the student's own Saturday (see scripts/lib/saturdayStudent.ts): previews take it, acceptance reads the
 * database clock, and the instant is never earlier than the real one. Owned students, deleted by id.
 */
import { createClient } from '@supabase/supabase-js'
import { addDays, weekdayOf } from '../src/lib/planning/studyWeek'
import { prospectiveWeek } from '../src/lib/planning/schedule'
import { saturdayStudent, type Fixture } from './lib/saturdayStudent'

if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new globalThis.URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin)) throw new Error('Local stack only: source its stack.env.')
const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const wd = (d: string) => weekdayOf(d)
const range = (w: { startDate: string; endDate: string }) => `${w.startDate}..${w.endDate}`
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

async function main() {
  const owned: string[] = []
  const make = (o: Partial<Parameters<typeof saturdayStudent>[1]> = {}) => saturdayStudent(admin, { prefix: 'satroll', owned, ...o })
  /** Preview, save, and report both. */
  const close = async (f: Fixture, answer?: Parameters<Fixture['preview']>[0], at?: Date) => {
    const p = await f.preview(answer, at)
    if (!p.ok) throw new Error(`preview: ${p.code} ${p.message}`)
    return p
  }
  try {
    console.log('\nThe resolver: a self-study cycle after a Saturday is exactly the next Monday-Sunday week')
    {
      const fromSat = prospectiveWeek([], '2026-12-14', '2026-12-12', 'UTC')
      check('after a cycle ending on Saturday: Monday 14 to Sunday 20', range(fromSat) === '2026-12-14..2026-12-20' && fromSat.days.length === 7, range(fromSat))
      const klass = prospectiveWeek([{ weekdays: [0] as any, starts_on: null, ends_on: null }], '2026-12-13', '2026-12-12', 'UTC')
      check('a class-led cycle still closes before the next class (Sunday class: Sunday to Saturday)', range(klass) === '2026-12-13..2026-12-19', range(klass))
      const shortOne = prospectiveWeek([{ weekdays: [3] as any, starts_on: '2026-12-16', ends_on: null }, { weekdays: [2] as any, starts_on: null, ends_on: '2026-12-15' }], '2026-12-13', '2026-12-12', 'UTC')
      check('a short class-led transition is kept (closes the day before the new first class)', shortOne.startDate === '2026-12-13' && shortOne.endDate <= '2026-12-15', range(shortOne))
    }

    console.log('\nSaturday, standard Monday-Sunday week, review eligible (an outside mock taken and chosen as the assessment)')
    const a = await make()
    check('the student is self-study and it is their own Saturday', wd(a.satDate) === 6 && a.local.weekday === 6 && a.open.ends_at_local === addDays(a.satDate, 1), `${a.satDate} ${JSON.stringify(a.local)} ${JSON.stringify(a.open)}`)
    const state = await a.state()
    check('the gate is the recorded outside mock', state.status === 'active' && state.gate.kind === 'external_mock')
    const before = await a.written()
    // Two tasks stay owed, the rest were done.
    const dueIds = state.status === 'active' ? state.dueTasks.map(t => t.id) : []
    const owedIds = dueIds.slice(0, 2)
    const p = await close(a, t => owedIds.includes(t.id) ? { happened: 'not_done', next: 'continue' } : { happened: 'completed' })
    const monday = addDays(a.satDate, 2), sunday = addDays(a.satDate, 8)
    check('the preview shows the next full week: Monday to Sunday', p.next.week.startDate === monday && p.next.week.endDate === sunday && p.next.week.days.length === 7, range(p.next.week))
    check('...and the student sees it dated (every shown day is inside it)', p.next.days.every(d => d.date >= monday && d.date <= sunday) && p.next.days.length > 0)
    check('the preview wrote no cycle, task, event or review', same(await a.written(), before))
    const draftsReady = (await admin.from('weekly_transition_drafts').select('id').eq('cycle_id', a.open.id).eq('status', 'ready').throwOnError()).data!
    check('only the server-owned draft exists, one ready', draftsReady.length === 1)
    const saved = await a.accept(p.draftId)
    check('confirming saves', saved.ok, saved.ok ? '' : `${saved.code}: ${saved.message}`)
    const after = await a.written()
    const cycles = after.cycles
    const opened = cycles.find(c => c.status === 'active')
    check('exactly one new cycle, with the previewed dates; the old one is closed', cycles.length === 2 && opened?.starts_at_local === monday && opened?.ends_at_local === sunday && cycles.some(c => c.id === a.open.id && c.status !== 'active'), JSON.stringify(cycles))
    const inNew = after.tasks.filter(t => t.cycle_id === opened?.id && !t.cancelled_at)
    check('the saved tasks are the previewed ones: same days, none outside the week', inNew.length > 0 && inNew.every(t => t.local_date! >= monday && t.local_date! <= sunday), JSON.stringify(inNew.map(t => t.local_date)))
    check('no new study on the Sunday paper day', inNew.every(t => !(wd(t.local_date!) === 0 && ['study', 'review'].includes(t.task_type))))
    const carried = inNew.filter(t => owedIds.length && ['study', 'review'].includes(t.task_type)).length
    check('carried work is attributed once: one continuation per owed task, not repeated', (after.tasks.length - before.tasks.length) === inNew.length && p.continuing.length === owedIds.length, `${p.continuing.length} continuing, ${inNew.length} saved (${carried} study/review)`)
    const replay = await a.accept(p.draftId)
    check('a retry after a lost reply returns the first receipt (same cycle, already closed)', replay.ok && replay.alreadyClosed && saved.ok && replay.nextCycleId === saved.nextCycleId, JSON.stringify(replay))
    check('...and adds no cycle, task, event or review', same(await a.written(), after))
    const third = await a.accept(p.draftId)
    check('a third attempt does the same', third.ok && third.alreadyClosed && same(await a.written(), after))

    console.log('\nBefore and after local midnight: the chosen dates do not move')
    {
      const m = await make()
      const atLocal = (date: string, time: string) => new Date(Math.max(Date.parse(`${date}T${time}:00Z`) + 12 * 3600_000, Date.now(), m.joined.getTime() + 60_000))   // a clock time in Etc/GMT+12
      const weeks: string[] = []
      for (const [date, time] of [[m.satDate, '14:00'], [m.satDate, '23:55'], [addDays(m.satDate, 1), '00:05']] as const) {
        const p = await m.preview(() => ({ happened: 'completed' }), atLocal(date, time))
        weeks.push(p.ok ? range(p.next.week) : `${p.code}: ${p.message}`)
      }
      check('Saturday 14:00, Saturday 23:55 and Sunday 00:05 all offer the same Monday-Sunday week', new Set(weeks).size === 1 && weeks[0] === `${addDays(m.satDate, 2)}..${addDays(m.satDate, 8)}`, weeks.join(' | '))
      const k = await make({ endsOnSaturday: true })
      const wk: string[] = []
      for (const [date, time] of [[k.satDate, '23:55'], [addDays(k.satDate, 1), '00:05']] as const) {
        const p = await k.preview(() => ({ happened: 'completed' }), atLocal(date, time))
        wk.push(p.ok ? range(p.next.week) : `${p.code}: ${p.message}`)
      }
      check('a Saturday-ending cycle read just before and just after midnight offers the same Monday-Sunday week', new Set(wk).size === 1 && wk[0] === `${addDays(k.satDate, 2)}..${addDays(k.satDate, 8)}`, wk.join(' | '))
    }

    console.log('\nSaturday, gate not open: nothing is offered')
    {
      const g = await make({ mock: false })
      const gs = await g.state()
      const w0 = await g.written()
      const refused = await g.preview(t => ({ happened: 'completed' }))
      check('no outside mock, no scored paper, before Sunday: the gate holds and the preview is refused', gs.status === 'active' && gs.gate.kind === 'not_ready' && !refused.ok && refused.code === 'gate_closed', JSON.stringify(refused.ok ? 'ok' : refused.code))
      check('...and nothing was written', same(await g.written(), w0))
    }

    console.log('\nSunday, the normal closing day')
    {
      const s = await make({ mock: false })
      const sunday0 = new Date(Math.max(Date.parse(`${s.open.ends_at_local}T14:00:00Z`) + 12 * 3600_000, Date.now(), s.joined.getTime() + 60_000))   // 14:00 on Sunday in Etc/GMT+12
      const state = await s.state(sunday0)
      check('on Sunday the cycle has reached its last day, the gate is the paper rule (no bank here: no paper can be assembled)', state.status === 'active' && state.gate.kind === 'no_paper_allowed', state.status === 'active' ? state.gate.kind : state.status)
      const p = await s.preview(t => ({ happened: 'completed' }), sunday0)
      check('closing without a paper (acknowledged) offers Monday to Sunday', p.ok && p.next.week.startDate === addDays(s.open.ends_at_local, 1) && p.next.week.days.length === 7 && wd(p.next.week.endDate) === 0, p.ok ? range(p.next.week) : p.message)
    }

    console.log('\nA later return, well after the cycle ended')
    {
      const r = await make()
      const wed = new Date(Date.parse(`${addDays(r.open.ends_at_local, 3)}T10:00:00Z`) + 12 * 3600_000)   // Wednesday 10:00 in Etc/GMT+12, after the week ended
      await r.recordMock().catch(() => {})
      const state = await r.state(wed)
      const p = await r.preview(t => ({ happened: 'not_done', next: 'later' }), wed)
      check('the catch-up week is the current Monday-Sunday week, not an invented series', state.status === 'active' && p.ok && p.next.week.startDate === addDays(r.open.ends_at_local, 1) && p.next.week.endDate === addDays(r.open.ends_at_local, 7), p.ok ? range(p.next.week) : p.message)
    }

    for (const [who, former] of [['the student now studies on their own', false], ['their classes are marked finished (route unchanged)', true]] as const) {
      console.log(`\nA stored cycle ending on Saturday, no classes: ${who}`)
      const c = await make(former ? { endsOnSaturday: true, classesFinished: true } : { endsOnSaturday: true })
      const sat = c.open.ends_at_local, gap = addDays(sat, 1), monday = addDays(sat, 2), sunday = addDays(sat, 8)
      check('fixture: the stored cycle ends on Saturday', wd(sat) === 6, sat)
      // Something booked on the Sunday in between: it must stay where it is and stay reachable.
      await admin.from('mock_appointments').insert({ user_id: c.id, kind: 'provider_mock', planned_date: gap, start_time: '09:00', duration_minutes: 270, label: 'Sunday mock', status: 'planned' }).throwOnError()
      const w0 = await c.written()
      const owed = (await c.state()) as { dueTasks: { id: string }[] }
      const first = owed.dueTasks[0].id
      const p = await close(c, t => t.id === first ? { happened: 'not_done', next: 'continue' } : { happened: 'completed' })
      check('the offered week is exactly Monday to Sunday', p.next.week.startDate === monday && p.next.week.endDate === sunday && p.next.week.days.length === 7, range(p.next.week))
      check('nothing is placed on the Sunday in between', p.next.days.every(d => d.date >= monday) && p.continuing.every(x => (x.sittings ?? [x.placement]).every(y => !y.date || y.date >= monday)))
      const stored = (await admin.from('weekly_transition_drafts').select('proposal').eq('id', p.draftId).single().throwOnError()).data!.proposal as { next: { starts_at_local: string; ends_at_local: string } }
      check('the saved draft has the same two dates', stored.next.starts_at_local === monday && stored.next.ends_at_local === sunday)
      check('the preview wrote nothing', same(await c.written(), w0))
      const saved = await c.accept(p.draftId)
      const after = await c.written()
      check('confirming creates one Monday-Sunday cycle', saved.ok && after.cycles.length === 2 && after.cycles.some(x => x.status === 'active' && x.starts_at_local === monday && x.ends_at_local === sunday), JSON.stringify(after.cycles))
      check('the prior cycle keeps its accepted dates', after.cycles.some(x => x.id === c.open.id && x.starts_at_local === c.open.starts_at_local && x.ends_at_local === sat))
      check('no Sunday-only or eight-day cycle exists, and nothing is dated on the Sunday in between', after.cycles.every(x => x.starts_at_local !== gap) && after.tasks.every(t => t.local_date !== gap))
      check('carried work is attributed once', after.tasks.length - w0.tasks.length === after.tasks.filter(t => t.cycle_id !== c.open.id && !t.cancelled_at).length && p.continuing.length === 1, `${p.continuing.length}`)
      const dup = await c.accept(p.draftId)
      check('a lost reply replays one receipt and writes nothing more', dup.ok && dup.alreadyClosed && saved.ok && dup.nextCycleId === saved.nextCycleId && same(await c.written(), after) && after.reviews === 1)
      check('the Sunday booking is untouched', (await admin.from('mock_appointments').select('planned_date, status').eq('user_id', c.id).single().throwOnError()).data!.planned_date === gap)

      const { weekForDate, planningWeekFor } = await import('../src/lib/planning/schedule')
      const holds = await weekForDate(c.id, gap)
      check('looking up the Sunday in between gives a week that contains it', holds.startDate <= gap && gap <= holds.endDate, range(holds))
      const planned = await planningWeekFor(c.id, gap)
      check('planning from that Sunday means the Monday-Sunday week', planned.startDate === monday && planned.endDate === sunday, range(planned))
      const onGap = new Date(Math.max(Date.parse(`${gap}T12:00:00Z`) + 12 * 3600_000, Date.now()))   // noon on that Sunday in Etc/GMT+12
      const state = await c.review.getWeeklyReviewState(c.id, onGap)
      check('on that Sunday the review waits for the new week (no second activation)', state.status === 'active' && state.cycle.startsAt === monday && state.gate.kind === 'not_ready', JSON.stringify(state.status === 'active' ? [state.cycle.startsAt, state.gate.kind] : state.status))
      check('and the accepted future week is intact after those reads', same(await c.written(), after))
    }

    console.log('\nStale and expired drafts write nothing and keep the answers')
    {
      const s = await make()
      const p = await close(s, () => ({ happened: 'completed' }))
      await admin.from('calendar_commitments').insert({ user_id: s.id, label: 'New booking', kind: 'work', recurrence: 'none', starts_at: new Date(Date.now() + 86_400_000).toISOString(), ends_at: new Date(Date.now() + 90_000_000).toISOString(), is_protected: true, status: 'active', source: 'student' }).throwOnError()
      const w0 = await s.written()
      const stale = await s.accept(p.draftId)
      check('a real change is refused as a change', !stale.ok && stale.code === 'stale', JSON.stringify(stale))
      check('...nothing was written', same(await s.written(), w0))
      const again = await s.preview(() => ({ happened: 'completed' }))
      check('...and the same answers preview again', again.ok)
      if (again.ok) {
        await admin.from('weekly_transition_drafts').update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq('id', again.draftId).throwOnError()
        const w1 = await s.written()
        const expired = await s.accept(again.draftId)
        check('an expired draft is refused and writes nothing', !expired.ok && expired.code === 'unavailable' && same(await s.written(), w1), JSON.stringify(expired))
        const saved = (await admin.from('weekly_transition_drafts').select('choices').eq('id', again.draftId).single().throwOnError()).data!.choices as Record<string, unknown>
        check('the answers are kept on the draft', Object.keys(saved).length > 0)
      }
    }

    console.log('\nA week with nothing in it, and a booked exam')
    {
      const e = await make()
      await admin.from('availability_windows').delete().eq('user_id', e.id).throwOnError()
      const p = await close(e, () => ({ happened: 'completed' }))
      check('no availability: the full week is still the offered week, holding no placed study', p.next.week.days.length === 7 && wd(p.next.week.startDate) === 1, range(p.next.week))
      const saved = await e.accept(p.draftId)
      check('it saves as one cycle', saved.ok && (await e.written()).cycles.length === 2)
    }
    {
      const x = await make()
      const examDay = addDays(x.satDate, 4)   // the Wednesday of the next week
      await admin.from('profiles').update({ registered: true, exam_date: examDay }).eq('id', x.id).throwOnError()
      const p = await close(x, () => ({ happened: 'completed' }))
      check('a booked exam: nothing is placed on or after the exam day', p.next.days.every(d => d.date < examDay), JSON.stringify(p.next.days.map(d => d.date)))
      check('...and the week is still the whole Monday-Sunday week', p.next.week.days.length === 7 && wd(p.next.week.startDate) === 1, range(p.next.week))
    }

    console.log('\nClass-led: the cycle closes before the next class')
    {
      const k = await make({ classes: [2, 4] })   // Tuesday and Thursday: cycles run Tuesday to Monday
      const state = await k.state()
      const first = k.open
      const p = state.status === 'active' ? await k.preview(() => ({ happened: 'completed' })) : null
      check('a class-led student closing early gets the cycle that starts on their class day and ends the day before the next one', !!p && p.ok && wd(p.next.week.startDate) === 2 && wd(p.next.week.endDate) === 1 && p.next.week.startDate === addDays(first.ends_at_local, 1), p ? (p.ok ? `${range(p.next.week)} after ${first.ends_at_local}` : p.message) : 'no state')
    }
  } catch (e) { failed++; console.log(`  ✗ stopped: ${(e as Error).stack}`) } finally {
    for (const id of owned) { const { error } = await admin.auth.admin.deleteUser(id); if (error) console.log(`  cleanup failed for ${id}: ${error.message}`) }
    console.log(`  removed ${owned.length} owned students`)
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
