/** What may be claimed about an account deletion, and what the server log says about it. Pure; no server. */
import { deletionOutcome, logDeletion } from '../src/lib/account/deletionOutcome'
import { makeCheck } from './lib/e2eSession'

const { check, finish } = makeCheck()
const answer = (status: number | undefined, code?: string) => async () => ({ error: { status, code, message: 'student@example.com could not be removed' } })
const present = async () => true, absent = async () => false, unreadable = async (): Promise<boolean> => { throw new Error('read lost') }

;(async () => {
  const cases: [string, Parameters<typeof deletionOutcome>, string][] = [
    ['a successful answer', [async () => ({ error: null }), unreadable], 'deleted'],
    ['a timeout or lost connection', [async () => { throw new Error('timeout') }, present], 'unknown'],
    ['no status at all', [answer(undefined), present], 'unknown'],
    ['status 0', [answer(0), present], 'unknown'],
    ['a refusal', [answer(422), present], 'not_deleted'],
    ['a server error with the account read back', [answer(500), present], 'not_deleted'],
    ['a server error with the account not found', [answer(500), absent], 'unknown'],
    ['a server error with an unreadable account', [answer(500), unreadable], 'unknown'],
    ['a gateway error, even with the account read back', [answer(502), present], 'unknown'],
    ['a gateway timeout', [answer(504), present], 'unknown'],
    ['a request timeout answer', [answer(408), present], 'unknown'],
    ['already gone', [answer(404, 'user_not_found'), absent], 'deleted'],
    ['a 404 that does not name the user', [answer(404), present], 'unknown'],
  ]
  for (const [label, args, want] of cases) { const got = await deletionOutcome(...args); check(`${label} → ${want}`, got.state === want, JSON.stringify(got)) }

  const lines: string[] = [], real = console.log
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')) }
  try { for (const a of [answer(422), answer(502)]) logDeletion(await deletionOutcome(a, present)); logDeletion({ state: 'deleted', reason: 'answered' }) } finally { console.log = real }
  const events = lines.map(l => JSON.parse(l))
  check('the log tells a confirmed failure from an unknown outcome, and stays quiet on success', events.map(e => e.event).join() === 'deletion_confirmed_failed,deletion_outcome_unknown' && events[0].reason === 'refused' && events[0].status === 422 && events[1].status === 502, lines.join('\n'))
  check('the log carries no address, id or provider text', !/@|could not be removed|[0-9a-f]{8}-[0-9a-f]{4}/i.test(lines.join()), lines.join('\n'))
  finish()
})()
