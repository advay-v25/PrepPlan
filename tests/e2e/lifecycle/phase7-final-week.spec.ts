import { expect, test, type Page } from '@playwright/test'
import { createStudent, FRESH_STUDENT_ONBOARDING } from '../../../scripts/lib/e2eSession'
import { shiftStudentTimeline } from '../../../scripts/lib/timeFixture'
import { todayInZone } from '../../../src/lib/planning/studyWeek'
import { addDays, admin, login, noHorizontalOverflow, RUN, removeStudent, wd } from './helpers'
import { scopedErrors } from './scopedErrors'

/**
 * Phase 7 · booked exam → final week → exam day → date passed → "I sat it", one run-owned student, desktop and 390 px.
 * SEEDED: whole-week time shifts, the exam date and the study times are written directly to stand in for elapsed time and long-horizon state.
 * Reviews, refusals, the exam statement, reminders and the export use the product's own pages and commands.
 */
const db = admin()
const blocks = async (uid: string) => (await db.from('plan_blocks').select('id, cycle_id, execution, local_date, duration_minutes, cancelled_at, revision').eq('user_id', uid).order('id').throwOnError()).data!
/** A fixed-offset zone where it is Monday to Wednesday now, so the proposed week has study days on both sides of a midweek exam. */
function earlyWeekZone() {
  return Array.from({ length: 27 }, (_, i) => i - 12).map(o => o === 0 ? 'Etc/GMT' : `Etc/GMT${o > 0 ? '-' : '+'}${Math.abs(o)}`)
    .find(z => [1, 2, 3].includes(wd(todayInZone(z))))
}
async function askCoach(page: Page, q: string) {
  await page.goto('/app/coach')
  const answers = page.getByText(/Your top step right now|so I have paused study suggestions/)
  await page.waitForLoadState('networkidle')
  const before = await answers.count()
  await page.getByRole('textbox', { name: 'Ask the coach' }).fill(q)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(answers).toHaveCount(before + 1)
  return answers.last().innerText()
}
/** The same next step on Home, the Roadmap, the exam page and in the Coach. */
async function sameNextStep(page: Page, title?: string) {
  await page.goto('/app')
  const heading = page.locator('#next-up-h')
  await expect(heading).toBeVisible()
  const t = title ?? (await heading.innerText()).trim()
  await expect(heading).toHaveText(t)
  const why = (await page.locator('.next-up__why').innerText()).trim()
  await noHorizontalOverflow(page)
  await page.goto('/app/exam')
  // The exam page leads with the same step; once the date has passed its own question panel is that step.
  await expect(page.getByRole('heading', { name: t, exact: true })).toBeVisible()
  await expect(page.locator('body')).toContainText(why)
  await noHorizontalOverflow(page)
  await page.goto('/app/curriculum?view=roadmap')
  await expect(page.locator('body')).toContainText(`Next action. ${t}. ${why}`)
  const coach = await askCoach(page, 'What should I do next?')
  expect(coach).toContain(`the same one Home shows, is “${t}”. ${why}`)
  await noHorizontalOverflow(page)
  return t
}
async function answerReview(page: Page) {
  for (const g of await page.getByRole('radiogroup', { name: /^What happened with / }).all()) await g.getByText('Not done', { exact: true }).click()
  for (const g of await page.getByRole('radiogroup', { name: /^What next for / }).all()) await g.getByText('Continue next week', { exact: true }).click()
  const ack = page.getByRole('checkbox', { name: /Close this week without a paper/ })
  if (await ack.isVisible()) await ack.check()
  for (const r of await page.getByRole('checkbox', { name: 'Leave unreported' }).all()) await r.check()
}
const preview = async (page: Page) => {
  await page.getByRole('button', { name: 'Preview next week' }).click()
  await expect(page.getByRole('heading', { name: 'Next week, as it will be saved' })).toBeVisible()
}

test('final week: a changed target refuses the open draft, nothing is planned past the exam, every page asks the same, and sitting it pauses study', async ({ page, context }) => {
  test.skip(process.env.E2E_SUITE !== 'local-stack', 'Seeds time and study state for an owned student on the local stack.')
  const zone = earlyWeekZone()
  test.skip(!zone, 'No time zone is early in the week right now, so a midweek exam cannot be seeded.')
  test.setTimeout(420_000)
  const owned: string[] = [], errors = scopedErrors()
  errors.attach(page)
  try {
    const S = await createStudent(db, `p7fw${RUN}`, { onboard: true, register: id => owned.push(id), onboarding: { ...FRESH_STUDENT_ONBOARDING, exam: { timezone: zone! } } })
    const today = () => todayInZone(zone!)
    let weeks = 0
    for (; weeks < 3; weeks++) {
      const c = (await db.from('planning_cycles').select('ends_at_local').eq('user_id', S.id).eq('status', 'active').single().throwOnError()).data!
      if (c.ends_at_local < today()) break
      await shiftStudentTimeline(S.id, 1, owned)
    }
    const examOn = async (date: string) => { await db.from('profiles').update({ exam_date: date, registered: true }).eq('id', S.id).throwOnError() }
    await examOn(addDays(today(), 40))
    await login(page, db, S.email, '/app/review-week')

    // 1. The target changes while the reviewed draft is open: saving is refused, nothing is written, the answers are kept.
    await answerReview(page)
    await preview(page)
    const before = await blocks(S.id)
    const exam = addDays(today(), 3)
    await examOn(exam)
    await errors.expecting([{ label: 'the draft prepared for the old date is refused', url: /\/api\/weekly-review\/accept$/, statuses: [409], min: 1, max: 1 }], async () => {
      await page.getByRole('button', { name: 'Save review and open next week' }).click()
      await expect(page.getByRole('alert').first()).toContainText(/changed/i)
    })
    expect(await blocks(S.id)).toEqual(before)
    await page.reload()
    const groups = page.getByRole('radiogroup', { name: /^What happened with / })
    await expect(groups.first()).toBeVisible()
    for (const g of await groups.all()) await expect(g.getByRole('radio', { name: 'Not done', exact: true })).toBeChecked()

    // 2. Rebuilt for the nearer exam: real work before it, nothing on or after it although those days have free windows.
    await answerReview(page)
    await preview(page)
    await noHorizontalOverflow(page)
    await page.getByRole('button', { name: 'Save review and open next week' }).click()
    await page.waitForURL(/\/app\/calendar/)
    const cycle = (await db.from('planning_cycles').select('id, ends_at_local').eq('user_id', S.id).eq('status', 'active').single().throwOnError()).data!
    const week = (await blocks(S.id)).filter(b => b.cycle_id === cycle.id && !b.cancelled_at && b.local_date)
    expect(week.length, 'work is planned before the exam').toBeGreaterThan(0)
    expect(week.filter(b => b.local_date! >= exam)).toEqual([])
    expect(cycle.ends_at_local >= exam, 'the week runs past the exam, so those days were really available').toBe(true)
    expect((await db.from('availability_windows').select('id', { count: 'exact', head: true }).eq('user_id', S.id)).count).toBeGreaterThan(0)

    // 3. Final week: one next step everywhere; an existing mock stays visible two days out and no new rehearsal is proposed.
    await db.from('mock_appointments').insert({ user_id: S.id, kind: 'provider_mock', planned_date: addDays(today(), 1), start_time: '05:00', duration_minutes: 135, label: 'Provider mock', status: 'planned' }).throwOnError()
    const accepted = await blocks(S.id)
    await sameNextStep(page)
    await page.goto('/app/exam')
    const stretch = page.locator('[data-final-stretch]')
    await expect(stretch.getByRole('heading', { name: 'Your final week' })).toBeVisible()
    await expect(stretch.locator('[data-stretch]').filter({ hasText: 'Provider mock' })).toBeVisible()
    await expect(stretch.locator('[data-stretch-waits]')).toContainText('A new full rehearsal')
    // Home lists the same steps and the same waiting reasons; Calendar and Tests keep the booked mock and Tests proposes no new one.
    const listed = async (url: string) => {
      await page.goto(url)
      await expect(stretch).toBeVisible()
      return { items: await stretch.locator('[data-stretch]').allInnerTexts(), waits: await stretch.locator('[data-stretch-waits] li').allInnerTexts() }
    }
    const onExam = await listed('/app/exam')
    expect(onExam.waits.length).toBeGreaterThan(0)
    expect(await listed('/app')).toEqual(onExam)
    await page.goto('/app/calendar')
    await expect(page.locator('body')).toContainText('Provider mock')
    await page.goto('/app/tests?view=mocks')
    await expect(page.locator('body')).toContainText('Provider mock')
    await expect(page.locator('body')).not.toContainText(/Start mocks now|Choose a recovery path/)
    await noHorizontalOverflow(page)
    // The Roadmap agrees: no new mock is proposed this late, and nothing owed is squeezed in.
    await page.goto('/app/curriculum?view=roadmap')
    await expect(page.locator('body')).not.toContainText(/Start mocks now|Choose a recovery path|weeks kept for mocks/)
    expect(await blocks(S.id)).toEqual(accepted)

    // 4. No study time left: the page says so and keeps the booked mock; nothing accepted moves.
    await db.from('availability_windows').delete().eq('user_id', S.id).throwOnError()
    await page.goto('/app/exam')
    await expect(stretch).toContainText('You have no free study time before your exam')
    await expect(stretch.locator('[data-stretch]').filter({ hasText: 'Provider mock' })).toBeVisible()
    await expect(stretch.locator('[data-stretch="maintenance"]').filter({ hasText: 'not on your calendar' })).toHaveCount(0)
    await noHorizontalOverflow(page)
    expect(await blocks(S.id)).toEqual(accepted)

    // 5. Reminders are on while the mock is ahead.
    const prefs = () => page.request.put('/api/reminders/prefs', { data: { assessmentReminders: true, weeklyReviewReminders: true }, headers: { origin: new URL(page.url()).origin } })
    expect((await (await prefs()).json()).sync).toBe('ok')
    const pending = async () => (await db.from('reminder_jobs').select('id').eq('user_id', S.id).eq('status', 'pending').throwOnError()).data!.length
    expect(await pending()).toBeGreaterThan(0)

    // 6. Exam day, then the day after: the app asks; it never assumes.
    await examOn(today())
    await sameNextStep(page, 'Your exam is today')
    await examOn(addDays(today(), -1))
    await sameNextStep(page, 'Did you sit the exam?')
    await page.goto('/app/calendar')
    await expect(page.locator('[data-exam-ask]')).toBeVisible()
    expect((await db.from('exam_completion').select('user_id').eq('user_id', S.id)).data).toEqual([])
    await page.goto('/app/exam')
    await expect(page.getByRole('link', { name: 'I deferred or missed it: choose a new date' })).toHaveAttribute('href', /\/onboarding\/exam/)

    // 7. A second tab changes the exam after this page was read: the statement is refused and nothing is recorded.
    await expect(page.getByRole('button', { name: 'I sat the exam', exact: true })).toBeEnabled()
    const second = await context.newPage()
    errors.attach(second)
    await second.goto('/app/exam')
    const version = Number((await db.from('profiles').select('onboarding_context_version').eq('id', S.id).single().throwOnError()).data!.onboarding_context_version)
    await db.from('profiles').update({ onboarding_context_version: version + 1 }).eq('id', S.id).throwOnError()
    await second.close()
    await errors.expecting([{ label: 'a stale exam statement is refused', url: /\/api\/exam$/, statuses: [409], min: 1, max: 1 }], async () => {
      await page.getByRole('button', { name: 'I sat the exam', exact: true }).click()
      await expect(page.getByRole('alert').filter({ hasText: 'changed in another tab' })).toBeVisible()
    })
    expect((await db.from('exam_completion').select('user_id').eq('user_id', S.id)).data).toEqual([])

    // 8. A lost reply after the commit: said as unconfirmed, and the page shows the saved truth on reload.
    await page.reload()
    await errors.expecting([{ label: 'injected lost reply', url: /\/api\/exam$/, failed: true, min: 1, max: 1 }], async () => {
      await page.route('**/api/exam', async r => { await r.fetch(); await r.abort('failed') })
      // By keyboard: the date field leads straight to the button.
      await page.getByLabel('The day you sat it').focus()
      const sat = page.getByRole('button', { name: 'I sat the exam', exact: true })
      for (let i = 0; i < 5 && !(await sat.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press('Tab')
      await expect(sat).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('alert').filter({ hasText: 'could not confirm' })).toBeVisible()
      await page.unroute('**/api/exam')
    })
    await page.reload()
    await expect(page.locator('[data-exam-phase="sat"]')).toBeVisible()
    await noHorizontalOverflow(page)

    // 9. Study is paused everywhere; history stays readable and exportable; reminders stop.
    await page.goto('/app')
    await expect(page.locator('[data-exam-sat]')).toBeVisible()
    await expect(page.locator('#next-up-h')).toHaveCount(0)
    await page.goto('/app/curriculum?view=roadmap')
    await expect(page.locator('body').getByText('Study is paused').first()).toBeVisible()
    expect(await askCoach(page, 'What should I do next?')).toContain('so I have paused study suggestions')
    await page.goto('/app/calendar')
    await expect(page.locator('[data-exam-sat]')).toContainText('none of it is waiting for you')
    await page.goto('/app/review-week')
    await expect(page.locator('[data-exam-sat]').or(page.getByText('There is no open week to review.'))).toBeVisible()
    await page.goto('/app/tests')
    await expect(page.getByRole('heading', { name: 'You sat the exam' })).toBeVisible()
    expect((await (await prefs()).json()).sync).toBe('ok')
    expect(await pending()).toBe(0)
    expect(await blocks(S.id), 'old tasks and minutes are untouched').toEqual(accepted)
    const exported = await page.request.get('/api/account/export')
    expect(exported.status()).toBe(200)
    const text = await exported.text()
    for (const b of accepted) expect(text).toContain(b.id)
    expect(text).toContain('Provider mock')
    expect(errors.unexpected).toEqual([])
  } finally {
    for (const id of owned) await removeStudent(db, id)
  }
})

test('an earlier booked date names the sessions it leaves on or after the exam and moves nothing', async ({ page }) => {
  test.skip(process.env.E2E_SUITE !== 'local-stack', 'Seeds a far-ahead session for an owned student on the local stack.')
  test.setTimeout(180_000)
  const owned: string[] = [], errors = scopedErrors()
  errors.attach(page)
  try {
    const S = await createStudent(db, `p7ed${RUN}`, { onboard: true, register: id => owned.push(id) })
    const booked = String((await db.from('profiles').select('exam_date').eq('id', S.id).single().throwOnError()).data!.exam_date)
    const earlier = addDays(booked, -4)
    // SEEDED long-horizon state: one accepted session between the new date and the old one.
    const task = (await db.from('plan_blocks').select('id').eq('user_id', S.id).eq('task_type', 'study').eq('execution', 'not_started').limit(1).single().throwOnError()).data!
    await db.from('plan_blocks').update({ local_date: addDays(booked, -2), day: addDays(booked, -2), placement: 'day_preferred', starts_at: null }).eq('id', task.id).throwOnError()
    const before = await blocks(S.id)
    await login(page, db, S.email, '/onboarding/exam?returnTo=/app/exam')
    await page.getByLabel('Exact booked exam date').fill(earlier)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(`1 session is dated on or after the new exam date (${earlier})`)).toBeVisible()
    await expect(page.locator('[data-setup-preview]')).toContainText(addDays(booked, -2))   // the affected session is named before anything is saved
    await noHorizontalOverflow(page)
    expect(await blocks(S.id)).toEqual(before)
    expect((await db.from('profiles').select('exam_date').eq('id', S.id).single().throwOnError()).data!.exam_date).toBe(booked)
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await page.waitForURL(url => url.pathname === '/app/exam')
    expect(await blocks(S.id)).toEqual(before)
    expect((await db.from('profiles').select('exam_date').eq('id', S.id).single().throwOnError()).data!.exam_date).toBe(earlier)
    expect(errors.unexpected).toEqual([])
  } finally {
    for (const id of owned) await removeStudent(db, id)
  }
})
