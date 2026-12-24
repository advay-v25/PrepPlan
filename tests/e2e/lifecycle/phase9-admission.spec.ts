import { expect, test } from '@playwright/test'
import { createStudent } from '../../../scripts/lib/e2eSession'
import { admin, login, noHorizontalOverflow, removeStudent, RUN } from './helpers'

/**
 * The private beta's front door, in the browser with admission set to invite-only on the run's own local stack (restored to open afterwards):
 * an account without an invitation, an invited one, a revoked one, what stays reachable without admission, and the public walkthrough.
 */
const db = admin()
const mode = async (value: 'open' | 'invite_only') => { await db.from('beta_settings').update({ value }).eq('key', 'admission').throwOnError() }

test('invite-only: uninvited is held at the door, invited gets in, revoked loses access, account controls and the walkthrough stay open', async ({ page, browser }) => {
  test.skip(process.env.E2E_SUITE !== 'local-stack', 'Changes the admission mode of the run-owned local stack.')
  test.setTimeout(240_000)
  const owned: string[] = [], errors: string[] = [], emails: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    // Created while sign-up was open: it exists, it is verified, and it holds no invitation.
    const stranger = await createStudent(db, `door-no${RUN}`, { onboard: true, register: id => owned.push(id) })
    await mode('invite_only')

    const refused = await db.auth.admin.createUser({ email: `integ+door-new${RUN}@example.com`, email_confirm: true })
    if (refused.data.user) owned.push(refused.data.user.id)
    expect(refused.error, 'an uninvited address cannot create an account at all').not.toBeNull()

    await login(page, db, stranger.email, '/app').catch(() => {})   // the redirect lands elsewhere than /app, which is the point
    await expect(page).toHaveURL(/\/not-invited/)
    await expect(page.getByRole('heading', { name: 'PrepPlan needs an invitation' })).toBeVisible()
    await noHorizontalOverflow(page)
    const api = await page.request.get('/api/curriculum/readiness')
    expect(api.status()).toBe(403)
    expect((await api.json()).code).toBe('NOT_ADMITTED')
    await page.getByRole('link', { name: 'Download or delete my data' }).click()
    await expect(page).toHaveURL(/\/account/)
    expect((await page.request.get('/api/account/export')).ok()).toBe(true)

    const invitedEmail = `integ+door-yes${RUN}@example.com`
    emails.push(invitedEmail)
    const invite = await db.rpc('create_beta_invitation', { p_email: invitedEmail, p_role: 'candidate', p_days: 7 })
    expect((invite.data as { ok: boolean }).ok).toBe(true)
    const made = await db.auth.admin.createUser({ email: invitedEmail, email_confirm: true })
    expect(made.error).toBeNull()
    owned.push(made.data.user!.id)
    await db.from('profiles').upsert({ id: made.data.user!.id, onboarding_status: 'not_started' }).throwOnError()
    const second = await browser.newContext({ viewport: page.viewportSize() })
    const invited = await second.newPage()
    invited.on('pageerror', e => errors.push(e.message))
    await login(invited, db, invitedEmail, '/onboarding').catch(() => {})
    await expect(invited).toHaveURL(/\/onboarding/)
    await expect(invited.getByRole('heading').first()).toBeVisible()
    expect((await invited.request.get('/api/onboarding/state')).ok()).toBe(true)

    // Revoked while signed in: the next thing they do is refused.
    await db.from('beta_invitations').update({ status: 'revoked' }).eq('email', invitedEmail).throwOnError()
    const after = await invited.request.get('/api/onboarding/state')
    expect(after.status()).toBe(403)
    await invited.goto('/app')
    await expect(invited).toHaveURL(/\/not-invited/)
    await second.close()

    const anonymous = await browser.newContext({ viewport: page.viewportSize() })
    const visitor = await anonymous.newPage()
    visitor.on('pageerror', e => errors.push(e.message))
    await visitor.goto('/demo')
    await expect(visitor.getByRole('heading', { name: 'Try a study week' })).toBeVisible()
    await expect(visitor.getByText('A fictional candidate, one example week.')).toBeVisible()
    await noHorizontalOverflow(visitor)
    await anonymous.close()
    expect(errors).toEqual([])
  } finally {
    await mode('open')
    for (const email of emails) await db.from('beta_invitations').delete().eq('email', email)
    for (const id of owned) await removeStudent(db, id)
  }
})
