/** One retry, only for a deadlock (the statement that lost wrote nothing). */
import assert from 'node:assert/strict'
import { onceMoreOnDeadlock } from '../src/lib/supabase/deadlock'

const run = async (replies: ({ code: string } | null)[]) => { let n = 0; const r = await onceMoreOnDeadlock(async () => ({ error: replies[n++] })); return { n, error: r.error } }
;(async () => {
  assert.deepEqual(await run([null]), { n: 1, error: null })
  assert.deepEqual(await run([{ code: '40P01' }, null]), { n: 2, error: null })
  assert.deepEqual(await run([{ code: '23514' }, null]), { n: 1, error: { code: '23514' } }, 'any other failure is returned as it is')
  assert.deepEqual(await run([{ code: '40P01' }, { code: '40P01' }, null]), { n: 2, error: { code: '40P01' } }, 'never more than once')
  console.log('PASS deadlock retry: once, and only for 40P01')
})()
