/**
 * Phase 8 joined journeys, desktop and 390px, on run-owned students (no question bank).
 *  1. Self-study: Home → its task → a reminder choice → a previewed setup change → a next-week draft that a later setup change makes stale → accept → Home.
 *  2. Class-led: a previewed availability change → the Coach's reviewed move → confirm → Calendar and Home agree; a task edited after the preview is refused.
 */
import { test, expect, type Page } from '@playwright/test'
import { createStudent, classLedPersona, FRESH_STUDENT_ONBOARDING } from '../../../scripts/lib/e2eSession'
import { shiftStudentTimeline } from '../../../scripts/lib/timeFixture'
import { addDays, admin, login, noHorizontalOverflow, RUN, removeStudent, saveSetup, startThisWeekToday, wd } from './helpers'
import { scopedErrors } from './scopedErrors'
import { todayInZone } from '../../../src/lib/planning/studyWeek'

const db = admin(), owned: string[] = [], se = scopedErrors()
test.beforeEach(({ page }) => { test.skip(process.env.E2E_SUITE !== 'local-stack', 'Uses owned timeline fixtures on the local stack.'); se.attach(page) })
test.afterAll(async () => { for (const id of owned.splice(0)) await removeStudent(db, id); expect(se.unexpected).toEqual([]) })

type Block = { id: string; title: string; revision: number; execution: string; local_date: string; duration_minutes: number; task_type: string; cycle_id: string; continued_from_task_id: string | null; cancelled_at: string | null; is_protected_commitment: boolean }
const blocks = async (uid: string) => (await db.from('plan_blocks').select('id, title, revision, execution, local_date, duration_minutes, task_type, cycle_id, continued_from_task_id, cancelled_at, is_protected_commitment').eq('user_id', uid).order('local_date').order('id').throwOnError()).data as Block[]
const activeCycle = async (uid: string) => (await db.from('planning_cycles').select('id, starts_at_local, ends_at_local').eq('user_id', uid).eq('status', 'active').single().throwOnError()).data!
const version = async (uid: string) => (await db.from('profiles').select('onboarding_context_version').eq('id', uid).single().throwOnError()).data!.onboarding_context_version as number
const WEEK = '/onboarding/week?returnTo=%2Fapp%2Fsettings'
async function sittingLimit(page: Page, minutes: number) {
  await page.goto(WEEK)
  await page.getByRole('button', { name: `${minutes} min`, exact: true }).click()
  await saveSetup(page, () => page.waitForURL(url => url.pathname === '/app/settings'))
}
async function answerReview(page: Page) {
  await page.goto('/app/review-week')
  for (const g of await page.getByRole('radiogroup', { name: /^What happened with / }).all()) await g.getByText('Not done', { exact: true }).click()
  for (const g of await page.getByRole('radiogroup', { name: /^What next for / }).all()) await g.getByText('Continue next week', { exact: true }).click()
  const ack = page.getByRole('checkbox', { name: /Close this week without a paper/ })
  if (await ack.isVisible()) await ack.check()
  for (const r of await page.getByRole('checkbox', { name: 'Leave unreported' }).all()) await r.check()
}

test('self-study: from Home through a setup change and a stale next-week draft to the next accepted week', async ({ page, context }) => {
  test.setTimeout(300_000)
  const s = await createStudent(db, `p8j${RUN}`, { onboard: true, register: id => owned.push(id), onboarding: { ...FRESH_STUDENT_ONBOARDING } })
  await startThisWeekToday(s.id)
  await login(page, db, s.email, '/app')

  // Home's next step opens that exact task.
  const heading = (await page.locator('#next-up-h').innerText()).trim()
  await page.locator('a[href*="task="]').first().click()
  await expect(page).toHaveURL(/\/app\/calendar\?.*task=/)
  const opened = new URL(page.url()).searchParams.get('task')!
  const target = (await blocks(s.id)).find(b => b.id === opened)!
  expect(target.title).toBe(heading)
  await expect(page.getByRole('dialog')).toContainText(target.title)
  await noHorizontalOverflow(page)

  // A reminder choice, saved on its own.
  await page.goto('/app/settings')
  await page.waitForLoadState('networkidle')   // the development build loads the saved choices twice
  await page.getByLabel('Email me when my weekly review is ready').check()
  await page.getByRole('button', { name: 'Save reminder choices' }).click()
  await expect(page.getByText(/^Saved/).first()).toBeVisible()

  // The week ends. The student answers the review and prepares next week under the current 45-minute limit.
  await shiftStudentTimeline(s.id, 1, owned)
  const closing = await activeCycle(s.id), before = await blocks(s.id)
  await answerReview(page)
  await page.getByRole('button', { name: 'Preview next week' }).click()
  await expect(page.getByRole('heading', { name: 'Next week, as it will be saved' })).toBeVisible()

  // In another tab the sitting limit drops to 30 (accepted work untouched): the open draft is now out of date.
  const other = await context.newPage(); se.attach(other)
  const v0 = await version(s.id)
  await other.goto(WEEK)
  await other.getByRole('button', { name: '30 min', exact: true }).click()
  await saveSetup(other, () => other.waitForURL(url => url.pathname === '/app/settings'))   // the week has ended: nothing accepted lies ahead, so there may be nothing to preview
  expect(await version(s.id)).toBe(v0 + 1)
  await other.close()
  expect(await blocks(s.id)).toEqual(before)

  await se.expecting([{ label: 'stale weekly draft refused', url: /\/api\/weekly-review\/accept$/, statuses: [409], min: 0, max: 1 }], async () => {
    const reply = page.waitForResponse(r => r.url().endsWith('/api/weekly-review/accept'))
    await page.getByRole('button', { name: 'Save review and open next week' }).click()
    expect((await (await reply).json()).ok).toBe(false)
    await expect(page.getByRole('button', { name: 'Preview next week' })).toBeVisible()
  })
  expect((await activeCycle(s.id)).id).toBe(closing.id)
  expect(await blocks(s.id)).toEqual(before)

  // A new draft uses the new limit; accepting it opens the next week.
  await answerReview(page)
  await page.getByRole('button', { name: 'Preview next week' }).click()
  await expect(page.getByRole('heading', { name: 'Next week, as it will be saved' })).toBeVisible()
  await page.getByRole('button', { name: 'Save review and open next week' }).click()
  await page.waitForURL(/\/app\/calendar/)
  const next = await activeCycle(s.id)
  expect(next.id).not.toBe(closing.id)
  const fresh = (await blocks(s.id)).filter(b => b.cycle_id === next.id && !b.cancelled_at && !b.continued_from_task_id && !['diagnostic', 'mock', 'recheck'].includes(b.task_type))
  expect(fresh.length).toBeGreaterThan(0)
  expect(fresh.filter(b => b.duration_minutes > 30).map(b => `${b.title} ${b.duration_minutes}`)).toEqual([])

  // Home now points into the new week, and the reminder choice is still the student's.
  await page.goto('/app')
  const href = await page.locator('a[href*="task="]').first().getAttribute('href')
  const homeTask = new URL(href!, page.url()).searchParams.get('task')
  expect((await blocks(s.id)).find(b => b.id === homeTask)?.cycle_id).toBe(next.id)
  await page.goto('/app/settings')
  await expect(page.getByLabel('Email me when my weekly review is ready')).toBeChecked()
  await noHorizontalOverflow(page)
})

test('class-led: an availability change, then the Coach’s reviewed move; Calendar and Home agree and a stale one writes nothing', async ({ page }) => {
  test.setTimeout(240_000)
  const s = await createStudent(db, `p8c${RUN}`, { onboard: true, register: id => owned.push(id), onboarding: (await classLedPersona(db)).options })
  await startThisWeekToday(s.id)
  const today = todayInZone('Europe/London')
  // The journey needs later days inside the open week: when the class week ends within two days, this owned week is extended.
  if ((await activeCycle(s.id)).ends_at_local < addDays(today, 3)) await db.from('planning_cycles').update({ ends_at_local: addDays(today, 6), ends_at: `${addDays(today, 7)}T00:00:00Z` }).eq('user_id', s.id).eq('status', 'active').throwOnError()
  const classes = async () => JSON.stringify((await db.from('calendar_commitments').select('id, weekdays, start_time, end_time, status, ends_on').eq('user_id', s.id).eq('kind', 'class').order('id').throwOnError()).data)
  const series = await classes()
  await login(page, db, s.email, '/app')
  const kept = await blocks(s.id)
  await sittingLimit(page, 60)
  expect(await blocks(s.id)).toEqual(kept)

  // Two movable tasks and a later day that has study time.
  const cycle = await activeCycle(s.id)
  const open = (await blocks(s.id)).filter(b => b.cycle_id === cycle.id && b.execution === 'not_started' && !b.cancelled_at && !b.is_protected_commitment && !['diagnostic', 'recheck'].includes(b.task_type))
  const windows = new Set((await db.from('availability_windows').select('weekday').eq('user_id', s.id).eq('status', 'active').throwOnError()).data!.map(w => w.weekday as number))
  const later = Array.from({ length: 6 }, (_, i) => addDays(today, i + 1)).filter(d => d <= cycle.ends_at_local && windows.has(wd(d)))
  const pairs = open.flatMap(t => later.filter(d => d > t.local_date).map(day => ({ t, day })))
  expect(pairs.length, 'fixture: a movable task and a later study day').toBeGreaterThan(0)
  const name = (d: string) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][wd(d)]

  /** Ask about one selected task; returns whether the Coach offered a change for some later day (a day may truthfully have no room). */
  const propose = async (skip: string[]) => {
    const said: string[] = []
    // One later day per task first, so a task the order rule holds back does not use up every attempt.
    const candidates = [...pairs].reverse().filter(p => !skip.includes(p.t.id)), perTask = [...new Map(candidates.map(p => [p.t.id, p])).values()]
    for (const { t, day } of [...perTask, ...candidates].slice(0, 14)) {
      await page.goto(`/app/coach?task=${encodeURIComponent(t.id)}`)
      const reply = page.waitForResponse(r => r.url().endsWith('/api/coach') && r.request().method() === 'POST')
      await page.getByRole('textbox', { name: 'Ask the coach' }).fill(`Move this task to ${name(day)}`)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      const body = await (await reply).json()
      if (body.proposals?.length) return { t, day }
      said.push(`${t.title.slice(0, 30)} -> ${day}: ${String(body.reply).slice(0, 220)}`)
    }
    throw new Error(`The Coach offered no move for any task and later study day\n${said.join('\n')}`)
  }
  const unchanged = await blocks(s.id)
  const first = await propose([])
  const card = page.getByRole('group', { name: 'Suggested change' }).last()
  await expect(card).toContainText(first.t.title.slice(0, 30))
  expect(await blocks(s.id), 'a preview writes nothing').toEqual(unchanged)
  await noHorizontalOverflow(page)
  const confirmed = page.waitForResponse(r => /\/api\/coach\/proposals\//.test(r.url()))
  await card.getByRole('button', { name: 'Confirm', exact: true }).click()
  const answer = await (await confirmed).json()
  expect(answer.ok, JSON.stringify({ answer, asked: first, card: await card.innerText() })).toBe(true)
  await expect.poll(async () => (await blocks(s.id)).find(b => b.id === first.t.id)!.local_date, { timeout: 20_000 }).not.toBe(first.t.local_date)
  const moved = (await blocks(s.id)).find(b => b.id === first.t.id)!
  expect(moved.local_date > first.t.local_date).toBe(true)
  expect(moved.duration_minutes).toBe(first.t.duration_minutes)
  expect((await blocks(s.id)).filter(b => b.id !== moved.id)).toEqual(unchanged.filter(b => b.id !== moved.id))
  expect(await classes()).toBe(series)

  // Calendar shows it on the new day; Home does not offer it as today's step.
  await page.goto(`/app/calendar?week=${moved.local_date}&view=agenda&task=${encodeURIComponent(moved.id)}`)
  await expect(page.getByRole('dialog')).toContainText(moved.title.slice(0, 30))
  await page.goto('/app')
  if (moved.local_date > today) await expect(page.locator(`a[href*="task=${moved.id}"]`).filter({ has: page.locator('#next-up-h') })).toHaveCount(0)

  // A second suggestion, then the task changes elsewhere before Confirm.
  const second = await propose([first.t.id])
  await db.from('plan_blocks').update({ title: `${second.t.title} (edited)` }).eq('id', second.t.id).throwOnError()   // seeded: the same task edited in another tab
  const staleState = await blocks(s.id)
  await se.expecting([{ label: 'stale Coach suggestion refused', url: /\/api\/coach\/proposals\//, statuses: [409], min: 1, max: 1 }], async () => {
    await page.getByRole('group', { name: 'Suggested change' }).last().getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(page.getByText(/changed since this was suggested/).last()).toBeVisible()
  })
  await expect.poll(async () => (await db.from('coach_proposals').select('status').eq('user_id', s.id).eq('kind', 'move_task').order('created_at', { ascending: false }).limit(1).single()).data!.status).toBe('stale')
  expect(await blocks(s.id)).toEqual(staleState)
  await noHorizontalOverflow(page)
})
