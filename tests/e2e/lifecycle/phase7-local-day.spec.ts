/**
 * The student's own day. First onboarding in the browser, in zones that are on different calendar dates at the same instant, and a student for whom it
 * is Sunday right now (the self-study paper day). Real clocks throughout: nothing here fakes the browser's or the server's time. Desktop and 390 px.
 * Injected-instant cases for the minutes around midnight are in scripts/onboarding-buffer-db-test.ts.
 */
import { test, expect, type Browser, type Page } from '@playwright/test'
import fs from 'node:fs'
import { createStudent } from '../../../scripts/lib/e2eSession'
import { shiftStudentTimeline } from '../../../scripts/lib/timeFixture'
import { addDays, todayInZone, utcToZonedParts, weekdayOf, zonedTimeToUtc } from '../../../src/lib/planning/studyWeek'
import { admin, captureHydration, login, noHorizontalOverflow, removeStudent, RUN } from './helpers'
import { scopedErrors } from './scopedErrors'

const db = admin()
const local = () => test.skip(process.env.E2E_SUITE !== 'local-stack', 'Owned fixtures on the local stack.')
const mondayOf = (d: string) => addDays(d, -((weekdayOf(d) + 6) % 7))
const proof: Record<string, unknown>[] = []
test.afterAll(({}, info) => {
  fs.mkdirSync('docs/evidence', { recursive: true })
  fs.writeFileSync(`docs/evidence/phase7-local-day-${info.project.name}-${RUN}.json`, JSON.stringify({ viewport: info.project.name, students: proof }, null, 1))
})

/** A browser that lives in `zone`, with this project's viewport and strict error capture. */
async function inZone(browser: Browser, zone: string) {
  const { viewport, isMobile, hasTouch, baseURL, locale } = test.info().project.use
  const context = await browser.newContext({ viewport, isMobile, hasTouch, baseURL, locale, timezoneId: zone })
  const page = await context.newPage(), errors = scopedErrors()
  errors.attach(page); captureHydration(page)
  return { context, page, errors }
}
const goContinue = async (page: Page, url: RegExp) => { await page.getByRole('button', { name: 'Continue' }).click(); await page.waitForURL(url) }
const savedZone = async (id: string) => (await db.from('profiles').select('timezone').eq('id', id).single().throwOnError()).data!.timezone as string

/** A fresh self-study student, onboarded through the UI in `zone`. Returns what was true at the moment the plan was accepted. */
async function onboard(page: Page, id: string, zone: string, other: { browser: Browser; zone: string }) {
  await page.goto('/onboarding/exam')
  await page.getByRole('button', { name: /^May/ }).click(); await page.getByRole('button', { name: 'Not yet' }).click(); await goContinue(page, /route/)
  expect(await savedZone(id), 'the browser zone, not the database default').toBe(zone)
  await page.goto('/onboarding/exam'); await page.reload()
  await expect(page.getByRole('button', { name: /^May/ })).toHaveAttribute('aria-pressed', 'true')
  await goContinue(page, /route/)
  expect(await savedZone(id), 'a reload after choosing the window keeps it').toBe(zone)
  // The same student returns from a browser somewhere else and saves the step again: the saved zone stays.
  const away = await inZone(other.browser, other.zone)
  try {
    await login(away.page, db, (await db.auth.admin.getUserById(id)).data.user!.email!, '/onboarding/exam')
    await expect(away.page.getByRole('button', { name: /^May/ })).toHaveAttribute('aria-pressed', 'true')
    await goContinue(away.page, /route/)
    expect(await savedZone(id), `a saved zone is not replaced by ${other.zone}`).toBe(zone)
    expect(away.errors.unexpected).toEqual([])
  } finally { await away.context.close() }
  await page.getByRole('button', { name: /^On my own/ }).click(); await goContinue(page, /position/)
  await page.getByRole('button', { name: 'Starting fresh' }).click(); await goContinue(page, /week/)
  await page.getByRole('button', { name: /^Weekday evenings/ }).click(); await page.getByRole('button', { name: /^(Weekends|Saturday morning)/ }).click()
  await page.getByLabel('Saturday end').fill('19:00'); await page.getByRole('button', { name: '45 min' }).click(); await goContinue(page, /plan/)
  await expect(page.getByRole('heading', { name: 'Your first week' })).toBeVisible()
  await noHorizontalOverflow(page)
  const at = new Date()
  await page.getByRole('button', { name: 'Accept and open Calendar' }).click(); await page.waitForURL(/\/app/)
  const cycle = (await db.from('planning_cycles').select('starts_at_local, ends_at_local, timezone').eq('user_id', id).eq('status', 'active').single().throwOnError()).data!
  const tasks = (await db.from('plan_blocks').select('local_date, task_type, starts_at').eq('user_id', id).is('cancelled_at', null).throwOnError()).data!
  return { at, today: todayInZone(zone, at), minutes: utcToZonedParts(at, zone).minutesOfDay, cycle, tasks }
}

function expectFirstWeek(r: Awaited<ReturnType<typeof onboard>>, zone: string) {
  const day = weekdayOf(r.today), monday = mondayOf(r.today), next = addDays(monday, 7)
  expect(r.cycle.timezone).toBe(zone)
  expect([weekdayOf(r.cycle.starts_at_local), weekdayOf(r.cycle.ends_at_local)]).toEqual([1, 0])
  // Sunday is the paper day: the next week. Monday to Friday: this week. Saturday: this week unless its last window is nearly over.
  if (day === 0) expect(r.cycle.starts_at_local).toBe(next)
  else if (day === 6) expect([monday, next]).toContain(r.cycle.starts_at_local)
  else expect(r.cycle.starts_at_local).toBe(monday)
  const study = r.tasks.filter(t => t.task_type === 'study')
  expect(study.length).toBeGreaterThan(0)
  expect(study.every(t => t.local_date! >= r.today && weekdayOf(t.local_date!) !== 0), JSON.stringify([r.today, study.map(t => t.local_date)])).toBe(true)
}

/** Calendar's "today" and a reminder's local send time both come from the saved zone. */
async function expectLocalTiming(page: Page, id: string, zone: string) {
  const today = todayInZone(zone)
  await page.goto('/app/calendar')
  await expect(page.getByRole('link', { name: 'Today', exact: true })).toHaveAttribute('href', new RegExp(`week=${today}&`))
  // The grid marks the day; a week with no accepted work (today is before the first week) has no grid to mark.
  await page.getByRole('link', { name: 'Today', exact: true }).click(); await page.waitForURL(new RegExp(`week=${today}`))
  await expect(page.locator('.calendar-page .cal-head')).toBeVisible()
  const marked = page.locator('#calendar-today')
  const week = (await db.from('planning_cycles').select('starts_at_local').eq('user_id', id).eq('status', 'active').single().throwOnError()).data!
  if (week.starts_at_local <= today) {   // the accepted week holds today (late in a day it may have no task until tomorrow)
    const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${today}T12:00:00Z`))
    await expect(marked).toHaveAttribute('aria-label', new RegExp(`^${weekday}\\w* ${Number(today.slice(8))}$`))
  } else {
    // Today is before the first week: the page says where that week is and offers it, with no pointer to a panel that is not there.
    const empty = page.locator('.calendar-empty')
    await expect(empty.getByRole('heading', { name: 'Nothing scheduled this week yet' })).toBeVisible()
    await expect(empty).toContainText('Your current study week starts on')
    await expect(empty).not.toContainText('next step above')
    await empty.getByRole('link', { name: 'Open that week' }).click()
    await expect(page.locator('.calendar-empty')).toHaveCount(0)
    await noHorizontalOverflow(page)
  }
  const date = addDays(today, 2)
  const mock = (await db.from('mock_appointments').insert({ user_id: id, kind: 'provider_mock', planned_date: date, start_time: '10:00', duration_minutes: 135, label: 'Provider mock', status: 'planned' }).select('id').single().throwOnError()).data!
  const saved = await page.request.put('/api/reminders/prefs', { data: { assessmentReminders: true }, headers: { origin: new URL(page.url()).origin } })
  expect((await saved.json()).sync).toBe('ok')
  const job = (await db.from('reminder_jobs').select('send_at').eq('user_id', id).eq('ref_id', mock.id).eq('status', 'pending').single().throwOnError()).data!
  expect(new Date(job.send_at).toISOString(), '18:00 the day before, in the student’s zone').toBe(zonedTimeToUtc(addDays(date, -1), '18:00', zone).toISOString())
  return { today, reminderSendAt: job.send_at }
}

const WEST = 'Pacific/Pago_Pago', EAST = 'Pacific/Kiritimati'   // UTC−11 and UTC+14: never on the same date
for (const [zone, away] of [[WEST, EAST], [EAST, WEST]] as const) {
  test(`first onboarding in ${zone}: saved zone, first week, Calendar today and reminder time`, async ({ browser }) => {
    local(); test.setTimeout(240_000)
    expect(todayInZone(WEST)).not.toBe(todayInZone(EAST))
    const owned: string[] = []
    const here = await inZone(browser, zone)
    try {
      const s = await createStudent(db, `day${RUN}`, { onboard: false, register: id => owned.push(id) })
      await login(here.page, db, s.email, '/onboarding/exam')
      const r = await onboard(here.page, s.id, zone, { browser, zone: away })
      expectFirstWeek(r, zone)
      const timing = await expectLocalTiming(here.page, s.id, zone)
      expect(here.errors.unexpected).toEqual([])
      proof.push({ case: 'first onboarding', zone, utc: r.at.toISOString(), localDate: r.today, weekday: weekdayOf(r.today), week: r.cycle.starts_at_local, otherZoneDate: todayInZone(away), ...timing })
    } finally { await here.context.close(); for (const id of owned) await removeStudent(db, id) }
  })
}

/** A zone whose calendar says Sunday right now: the suite's own London first. None exists from Monday 12:00 UTC to Saturday 10:00 UTC. */
const sundayZone = () => ['Europe/London', 'America/Los_Angeles', 'Pacific/Pago_Pago', 'Etc/GMT+12', 'Asia/Kolkata', 'Pacific/Auckland', 'Pacific/Kiritimati'].find(z => weekdayOf(todayInZone(z)) === 0)

test('on the student’s own Sunday: a fresh student accepts the week from tomorrow, and a week ending today closes with its work kept', async ({ browser }) => {
  local(); test.setTimeout(300_000)
  const zone = sundayZone()
  test.skip(!zone, 'It is Sunday nowhere right now; the injected-instant cases in onboarding-buffer-db-test cover the rule.')
  const owned: string[] = []
  const here = await inZone(browser, zone!)
  try {
    const s = await createStudent(db, `sun${RUN}`, { onboard: false, register: id => owned.push(id) })
    await login(here.page, db, s.email, '/onboarding/exam')
    const r = await onboard(here.page, s.id, zone!, { browser, zone: zone === EAST ? WEST : EAST })
    expect(weekdayOf(r.today), `accepted at ${r.at.toISOString()}, ${r.today} in ${zone}`).toBe(0)
    expectFirstWeek(r, zone!)
    expect(r.tasks.filter(t => t.local_date! <= r.today)).toEqual([])
    // The same week one week older ends TODAY (only this owned student's recorded dates move).
    await shiftStudentTimeline(s.id, 1, owned)
    const week = (await db.from('planning_cycles').select('id, ends_at_local').eq('user_id', s.id).eq('status', 'active').single().throwOnError()).data!
    expect(week.ends_at_local).toBe(r.today)
    await here.page.goto('/app/review-week')
    const groups = here.page.getByRole('radiogroup', { name: /^What happened with / })
    await expect(groups.first()).toBeVisible()
    await groups.first().getByText('Done', { exact: true }).click()
    for (let i = 1; i < await groups.count(); i++) await groups.nth(i).getByText('Not done', { exact: true }).click()
    for (const g of await here.page.getByRole('radiogroup', { name: /^What next for / }).all()) await g.getByText('Keep for later', { exact: true }).click()
    const ack = here.page.getByRole('checkbox', { name: /Close this week without a paper/ }); if (await ack.isVisible()) await ack.check()
    await here.page.getByRole('button', { name: 'Preview next week' }).click()
    await here.page.getByRole('button', { name: 'Save review and open next week' }).click()
    await here.page.waitForURL(/\/app\/calendar/)
    const cycles = (await db.from('planning_cycles').select('id, status, starts_at_local').eq('user_id', s.id).order('starts_at_local').throwOnError()).data!
    expect(cycles.map(c => c.status)).toEqual(['closed', 'active'])
    expect(cycles[1].starts_at_local).toBe(addDays(r.today, 1))
    const done = (await db.from('plan_blocks').select('cycle_id, execution').eq('user_id', s.id).eq('execution', 'completed').throwOnError()).data!
    expect(done, 'the one task reported completed stays in the closed week').toEqual([{ cycle_id: week.id, execution: 'completed' }])
    expect((await db.from('plan_blocks').select('id').eq('user_id', s.id).eq('cycle_id', cycles[1].id).lte('local_date', r.today).throwOnError()).data).toEqual([])
    expect(here.errors.unexpected).toEqual([])
    proof.push({ case: 'own Sunday', zone, utc: r.at.toISOString(), localDate: r.today, weekday: 'Sunday', firstWeek: r.cycle.starts_at_local, nextWeek: cycles[1].starts_at_local, zoneChosen: 'first listed zone whose calendar is Sunday at run time; no clock altered' })
  } finally { await here.context.close(); for (const id of owned) await removeStudent(db, id) }
})
