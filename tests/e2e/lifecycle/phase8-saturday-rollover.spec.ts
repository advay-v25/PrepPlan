import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import { createStudent, FRESH_STUDENT_ONBOARDING } from '../../../scripts/lib/e2eSession'
import { shiftStudentTimeline } from '../../../scripts/lib/timeFixture'
import { saturdayZone, studyDayZone, sundayZone } from '../../../scripts/lib/studyDayZone'
import { todayInZone, utcToZonedParts } from '../../../src/lib/planning/studyWeek'
import { addDays, admin, login, noHorizontalOverflow, removeStudent, RUN, wd } from './helpers'

/**
 * Closing a week around the weekend (owner decision, 7 Dec 2026): the next self-study plan is exactly the next Monday-Sunday week. A week stored as
 * ending on a Saturday (what stopping classes leaves) keeps its dates; the Sunday after it is in no plan. Desktop and 390 px, real review to saved week.
 * Each case needs the STUDENT'S own local day; a case with no zone on that day right now is skipped with the window in which to run it.
 * The review is opened by an existing route: a recorded outside mock on a Saturday, otherwise the no-paper acknowledgement (no bank here).
 */
const db = admin()
const mondayZone = () => {
  for (let offset = -12; offset <= 14; offset++) {
    const zone = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
    const p = utcToZonedParts(new Date(), zone), hour = Number(p.time.slice(0, 2))
    if (wd(p.date) === 1 && hour >= 1 && hour <= 21) return zone
  }
  return null
}
const DAYS = { Saturday: { weekday: 6, zone: saturdayZone, window: 'Friday 11:00 to Sunday 11:00 UTC' }, Sunday: { weekday: 0, zone: sundayZone, window: 'Saturday 11:00 to Monday 11:00 UTC' }, Monday: { weekday: 1, zone: mondayZone, window: 'Sunday 11:00 to Tuesday 11:00 UTC' } } as const
/** `ends` is the stored cycle's last day relative to the student's today. */
const CASES = [
  { name: 'Saturday, a normal week ending tomorrow', day: 'Saturday', ends: 1 },
  { name: 'Saturday, a week stored as ending today', day: 'Saturday', ends: 0 },
  { name: 'Sunday, a normal week ending today', day: 'Sunday', ends: 0 },
  { name: 'Sunday between plans, a week that ended yesterday on Saturday', day: 'Sunday', ends: -1 },
  { name: 'Monday after the Sunday between plans', day: 'Monday', ends: -2 },
] as const

const cycles = async (uid: string) => (await db.from('planning_cycles').select('id, starts_at_local, ends_at_local, status').eq('user_id', uid).order('starts_at_local').throwOnError()).data!
const blocks = async (uid: string) => (await db.from('plan_blocks').select('id, cycle_id, local_date, cancelled_at, task_type').eq('user_id', uid).order('id').throwOnError()).data!
const shownRange = async (page: Page, week: string) => {
  await page.goto(`/app/calendar?week=${week}&view=agenda`)
  await page.locator('details.cal-export summary').click()
  return [await page.locator('details.cal-export input[type="date"]').first().inputValue(), await page.locator('details.cal-export input[type="date"]').nth(1).inputValue()]
}

for (const c of CASES) {
  test(`${c.name}: dated preview, one saved week, then Calendar and Home`, async ({ page }, info) => {
    const spec = DAYS[c.day], zone = spec.zone()
    test.skip(!zone, `No time zone is on a ${c.day} between 01:00 and 21:00 right now; run it then (${spec.window}).`)
    test.skip(process.env.E2E_SUITE !== 'local-stack', 'This scenario uses owned fixtures on the local stack.')
    test.setTimeout(300_000)
    const owned: string[] = [], errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    try {
      const s = await createStudent(db, `roll${RUN}`, { onboard: true, register: id => owned.push(id), onboarding: { ...FRESH_STUDENT_ONBOARDING, exam: { ...FRESH_STUDENT_ONBOARDING.exam, timezone: zone! } } })
      const today = todayInZone(zone!), local = utcToZonedParts(new Date(), zone!)
      expect(wd(today)).toBe(spec.weekday)
      const wantEnd = addDays(today, c.ends)
      const endsSaturday = wd(wantEnd) === 6
      const sundayEnd = endsSaturday ? addDays(wantEnd, 1) : wantEnd
      let open = (await cycles(s.id)).find(x => x.status === 'active')!
      if (open.ends_at_local > sundayEnd) { await shiftStudentTimeline(s.id, Math.round((Date.parse(open.ends_at_local) - Date.parse(sundayEnd)) / (7 * 86_400_000)), owned); open = (await cycles(s.id)).find(x => x.status === 'active')! }
      expect(open.ends_at_local).toBe(sundayEnd)
      if (endsSaturday) {
        await db.from('planning_cycles').update({ ends_at_local: wantEnd, anchor_day: 6 }).eq('id', open.id).throwOnError()   // FIXTURE: this owned week is stored as ending on the Saturday
        open = (await cycles(s.id)).find(x => x.status === 'active')!
      }
      expect(open.ends_at_local).toBe(wantEnd)
      const gap = endsSaturday ? addDays(wantEnd, 1) : null
      const monday = addDays(wantEnd, endsSaturday ? 2 : 1), sunday = addDays(monday, 6)
      expect([wd(monday), wd(sunday)]).toEqual([1, 0])
      if (c.day === 'Saturday') await db.from('mock_outcomes').insert({ user_id: s.id, planned_date: today, actual_date: today, kind: 'provider_mock', outcome: 'taken', reported_result: '48% (synthetic self-report fixture)', choice_at_record: 'use_mock' }).throwOnError()
      if (gap) await db.from('mock_appointments').insert({ user_id: s.id, kind: 'provider_mock', planned_date: gap, start_time: '09:00', duration_minutes: 270, label: 'Sunday booking', status: 'planned' }).throwOnError()
      info.annotations.push({ type: 'clock', description: `zone ${zone}, local ${local.date} ${local.time}, UTC ${new Date().toISOString()}, stored cycle ${open.starts_at_local}..${open.ends_at_local}, expected next ${monday}..${sunday}` })
      console.log(`CLOCK[${c.name}] zone=${zone} local=${local.date} ${local.time} utc=${new Date().toISOString()} stored=${open.starts_at_local}..${open.ends_at_local} next=${monday}..${sunday}`)
      const before = { blocks: await blocks(s.id), cycles: await cycles(s.id) }

      await login(page, db, s.email, '/app')
      if (gap === today) {
        // Before any review, on the Sunday between plans: Calendar says what the day is and keeps its booking.
        await page.goto('/app/calendar?view=agenda')
        await expect(page.locator('[data-between-plans]')).toBeVisible()
        await expect(page.getByText('Sunday booking').first()).toBeVisible()
        await noHorizontalOverflow(page)
      }

      await page.goto('/app/review-week')
      // One task is left unfinished (and kept for later); the rest are done, so the new week has new work to place.
      for (const [i, group] of (await page.getByRole('radiogroup', { name: /^What happened with / }).all()).entries()) await group.getByText(i === 0 ? 'Not done' : 'Done', { exact: true }).click()
      for (const group of await page.getByRole('radiogroup', { name: /^What next for / }).all()) await group.getByText('Keep for later', { exact: true }).click()
      const ack = page.getByRole('checkbox', { name: /Close this week without a paper/ })
      if (await ack.isVisible()) await ack.check()
      const preview = page.getByRole('button', { name: 'Preview next week' })
      try { await expect(preview).toBeEnabled({ timeout: 20_000 }) }
      catch { throw new Error(`"Preview next week" stayed disabled (${c.name}, ${zone}). The review page said: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 500)}`) }
      await preview.click()
      await expect(page.getByRole('heading', { name: 'Next week, as it will be saved' })).toBeVisible()
      await expect(page.getByRole('heading', { name: `Planned for ${monday} – ${sunday}` })).toBeVisible()
      await noHorizontalOverflow(page)
      const draft = (await db.from('weekly_transition_drafts').select('proposal').eq('cycle_id', open.id).eq('status', 'ready').single().throwOnError()).data!.proposal as { next: { starts_at_local: string; ends_at_local: string } }
      expect([draft.next.starts_at_local, draft.next.ends_at_local]).toEqual([monday, sunday])
      expect({ blocks: await blocks(s.id), cycles: await cycles(s.id) }).toEqual(before)

      await page.getByRole('button', { name: 'Save review and open next week' }).click()
      await page.waitForURL(/\/app\/calendar/)
      const after = await cycles(s.id)
      expect(after.map(x => [x.status, x.starts_at_local, x.ends_at_local])).toEqual([['closed', open.starts_at_local, open.ends_at_local], ['active', monday, sunday]])
      const saved = (await blocks(s.id)).filter(b => b.cycle_id === after[1].id && !b.cancelled_at)
      // Work kept for later is carried unplaced (no day); everything with a day is inside the week.
      expect(saved.every(b => b.local_date === null || (b.local_date >= monday && b.local_date <= sunday))).toBe(true)
      expect(saved.some(b => b.local_date !== null)).toBe(true)
      if (gap) expect((await blocks(s.id)).filter(b => b.local_date === gap)).toEqual([])

      expect(await shownRange(page, monday)).toEqual([monday, sunday])
      if (gap) {
        expect(await shownRange(page, open.starts_at_local)).toEqual([open.starts_at_local, gap])
        await expect(page.locator('[data-between-plans]')).toBeVisible()
        await expect(page.getByText('Sunday booking').first()).toBeVisible()
        await page.goto(`/app/calendar?week=${gap}&view=agenda`)
        await expect(page.getByText('Sunday booking').first()).toBeVisible()
      }
      await page.goto('/app')
      await expect(page.locator('#next-up-h')).toBeVisible()
      await noHorizontalOverflow(page)
      console.log(`HOME[${c.name}] ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 420)}`)
      await page.goto('/app/curriculum?view=roadmap')
      await expect(page.getByRole('heading', { name: 'Where you stand' })).toBeVisible()

      // Reload and come back to the review: nothing offers a second week.
      await page.goto('/app/review-week')
      await page.reload()
      await expect(page.getByRole('button', { name: 'Save review and open next week' })).toHaveCount(0)
      expect(await cycles(s.id)).toEqual(after)
      if (process.env.SHOTS_DIR) { fs.mkdirSync(process.env.SHOTS_DIR, { recursive: true }); await page.goto(`/app/calendar?week=${monday}&view=agenda`); await page.screenshot({ path: `${process.env.SHOTS_DIR}/${info.project.name}-${c.name.replace(/\W+/g, '-')}.png` }) }
      expect(errors).toEqual([])
    } finally { for (const id of owned) await removeStudent(db, id) }
  })
}

test('a week that is not yet reviewable offers no preview and writes nothing', async ({ page }) => {
  test.skip(process.env.E2E_SUITE !== 'local-stack', 'This scenario uses owned fixtures on the local stack.')
  test.setTimeout(240_000)
  const owned: string[] = []
  try {
    const zone = studyDayZone()
    const s = await createStudent(db, `rollno${RUN}`, { onboard: true, register: id => owned.push(id), onboarding: { ...FRESH_STUDENT_ONBOARDING, exam: { ...FRESH_STUDENT_ONBOARDING.exam, timezone: zone } } })
    const open = (await cycles(s.id)).find(x => x.status === 'active')!
    expect(open.ends_at_local > todayInZone(zone)).toBe(true)
    const before = { blocks: await blocks(s.id), cycles: await cycles(s.id) }
    await login(page, db, s.email, '/app/review-week')
    await expect(page.getByText(/The review opens once the weekly paper is scored, or on that day/)).toBeVisible()
    const preview = page.getByRole('button', { name: 'Preview next week' })
    if (await preview.count()) await expect(preview).toBeDisabled()
    await noHorizontalOverflow(page)
    expect({ blocks: await blocks(s.id), cycles: await cycles(s.id) }).toEqual(before)
    expect((await db.from('weekly_transition_drafts').select('id').eq('user_id', s.id).throwOnError()).data).toEqual([])
  } finally { for (const id of owned) await removeStudent(db, id) }
})
