import { trace } from '../../../../lib/ops/trace'
import { NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { createClient, clearSessionCookies } from '../../../../lib/supabase/server'
import { createAdminClient } from '../../../../lib/supabase/admin'
import { removeOwnedStorage } from '../../../../lib/account/storageCleanup'
import { deletionOutcome, logDeletion, type DeletionOutcome } from '../../../../lib/account/deletionOutcome'
import { isRecentAuthClaim, RECENT_AUTH_MINUTES } from '../../../../lib/auth/recentAuth'
import { verifiedSession } from '../../../../lib/auth/recoverySession'
import { rateLimit, sessionIsActive } from '../../../../lib/auth/securityServer'
import { JsonInputError, readBoundedJson } from '../../../../lib/auth/requestSecurity'
import { boundedStage } from '../../../../lib/ops/requestBudget'

export const dynamic = 'force-dynamic'
/** Deletion needs THIS session to have authenticated within this window (a stolen idle session cannot delete the account). */
export const RECENT_SIGN_IN_MINUTES = RECENT_AUTH_MINUTES
const NOT_DELETED = 'Your account wasn’t deleted. You can try again.'
/** A failure before or instead of the deletion: logged as confirmed, and said plainly. */
const notDeleted = (why: Pick<DeletionOutcome, 'reason' | 'status'>, status: number, body: Record<string, unknown>, more = '', headers?: HeadersInit) => {
  logDeletion({ ...why, state: 'not_deleted' })   // `why.status` is the provider's, when it answered
  return NextResponse.json({ accountDeleted: false, error: NOT_DELETED + more, ...body }, { status, headers })
}

/**
 * Deliberate account deletion. Body: { confirmEmail } — the student types their own email address. The sign-in must be recent.
 * Deleting the auth user cascades to every row the student owns (study data, assessment records, reminders and pending reminder jobs).
 * What stays: a one-way hash of the id with a timestamp (a pseudonymous record that a deletion happened; anyone who already knew the id could recompute the hash), and the provider's backups until they age out.
 * Storage deletion and provider account deletion are separate. "Wasn’t deleted" needs proof (see deletionOutcome); otherwise the outcome is reported as unknown.
 */
export async function POST(request: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()      // verified with the auth server: a deleted account's old token fails here
  if (!user) return NextResponse.json({ error: 'Sign in to delete your account.' }, { status: 401 })
  let body: { confirmEmail?: unknown } | null
  try { body = await readBoundedJson(request, 2048) as typeof body }
  catch (error) {
    if (error instanceof JsonInputError) return NextResponse.json({ error: error.message }, { status: error.status })
    return NextResponse.json({ error: 'PrepPlan could not read this request.' }, { status: 400 })
  }
  if (!user.email || !body || typeof body.confirmEmail !== 'string' || body.confirmEmail.trim().toLowerCase() !== user.email.toLowerCase()) {
    return NextResponse.json({ code: 'CONFIRMATION_REQUIRED', error: 'Type your account email address to confirm. Nothing was deleted.' }, { status: 400 })
  }
  let fresh = false
  try {
    const session = await verifiedSession(supabase)
    fresh = !!session && session.userId === user.id && isRecentAuthClaim(session.claims.amr) && await sessionIsActive(user.id, session.id)
  } catch {
    return notDeleted({ reason: 'session_check' }, 503, { code: 'AUTH_UNAVAILABLE' })
  }
  if (!fresh) {
    return NextResponse.json({ code: 'RECENT_SIGN_IN_REQUIRED', error: `For your safety, sign in again (within the last ${RECENT_SIGN_IN_MINUTES} minutes) and then delete your account. Nothing was deleted.` }, { status: 403 })
  }
  const limited = await rateLimit('account_delete', user.id)
  if (limited) return notDeleted({ reason: 'rate_limit' }, limited.status, { code: 'RATE_LIMITED' }, ' Wait a little first.', limited.headers)
  const admin = createAdminClient()
  const hash = createHash('sha256').update(user.id).digest('hex')
  // Owned files (none exist today) go first through the Storage API; a failure there means the account deletion was never asked for. Removed files stay removed on retry.
  const files = await removeOwnedStorage(user.id)
  const gone = (n: number) => n > 0 ? ` ${n} file${n === 1 ? ' was' : 's were'} already removed and stay removed; that cannot be undone.` : ''
  if (!files.ok) return notDeleted({ reason: 'files' }, 500, { code: 'CLEANUP_INCOMPLETE', filesRemoved: files.removed }, gone(files.removed))
  // Files and account are NOT one transaction. Auth deletion cascades every owned row, reminder preference and pending reminder job in one database
  // transaction: if it fails the account and its data are exactly as they were, but files removed above stay removed. The message says which is which.
  // A reminder already handed to the provider cannot be recalled.
  const audit = async (outcome: 'failed' | 'deleted') => {
    try { const { error: e } = await admin.from('account_deletions').insert({ user_hash: hash, outcome }); if (e) console.error(`[account delete] audit write (${outcome}) failed:`, e.message) }
    catch (e) { console.error(`[account delete] audit write (${outcome}) threw:`, (e as Error).message) }
  }
  const outcome = await deletionOutcome(
    () => boundedStage('delete account', 15_000, () => admin.auth.admin.deleteUser(user.id)),
    () => boundedStage('read account back', 5_000, async () => (await admin.auth.admin.getUserById(user.id)).data.user?.id === user.id),
  )
  if (outcome.state === 'unknown') {
    logDeletion(outcome)
    return NextResponse.json({ code: 'DELETE_OUTCOME_UNKNOWN', filesRemoved: files.removed,
      error: `We couldn’t confirm whether your account was deleted.${gone(files.removed)} If you can still sign in with your existing credentials, you can retry from Account.` }, { status: 502 })
  }
  if (outcome.state === 'not_deleted') {
    await audit('failed')
    return notDeleted(outcome, 500, { code: 'DELETE_FAILED', filesRemoved: files.removed }, gone(files.removed))
  }
  // The account is GONE at this point. An audit-write failure (returned error or thrown) is logged and never changes the outcome.
  await audit('deleted')
  await clearSessionCookies()
  trace('account', 'deleted', {})
  return NextResponse.json({ success: true })
}

/** The immediate-delete endpoint is retired: deletion now needs confirmation and a recent sign-in. */
export async function DELETE() {
  return NextResponse.json({ code: 'RETIRED', error: 'Use POST with your email address to confirm.' }, { status: 410 })
}
