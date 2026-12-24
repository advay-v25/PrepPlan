import { trace } from '../ops/trace'

/** 'not_deleted' only on proof; anything that could still have removed the account is 'unknown'. */
export type DeletionOutcome = { state: 'deleted' | 'not_deleted' | 'unknown'; reason: 'answered' | 'already_gone' | 'refused' | 'failed_account_present' | 'files' | 'session_check' | 'rate_limit' | 'no_answer' | 'server_error'; status?: number }

export async function deletionOutcome(remove: () => Promise<{ error: { status?: number; code?: string } | null }>, stillExists: () => Promise<boolean>): Promise<DeletionOutcome> {
  const answer = await remove().catch(() => null)
  if (answer && !answer.error) return { state: 'deleted', reason: 'answered' }
  const status = answer?.error?.status
  if (!status) return { state: 'unknown', reason: 'no_answer' }
  if (answer!.error!.code === 'user_not_found') return { state: 'deleted', reason: 'already_gone', status }
  if (status >= 400 && status < 500 && status !== 404 && status !== 408) return { state: 'not_deleted', reason: 'refused', status }
  // A 500 is the auth server's own finished answer: with the account still readable afterwards, nothing was deleted. A gateway status proves nothing,
  // because the work may still be running behind it.
  if (status === 500 && await stillExists().catch(() => false)) return { state: 'not_deleted', reason: 'failed_account_present', status }
  return { state: 'unknown', reason: 'server_error', status }
}

/** Privacy-safe by construction: a fixed event name, a fixed reason and a status number. No id, address or provider text. */
export function logDeletion({ state, reason, status }: DeletionOutcome) {
  if (state !== 'deleted') trace('account', state === 'not_deleted' ? 'deletion_confirmed_failed' : 'deletion_outcome_unknown', { reason, status })
}
