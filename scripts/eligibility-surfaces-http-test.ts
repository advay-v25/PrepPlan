/**
 * One rule, every student surface. With a fixture bank on the dev app, its rights record is withdrawn: counts, previews, reservation, adaptive
 * practice and the re-check must all say there is nothing, together, while the finished result stays as it was. Restored, they all offer it again.
 * Local stack only; needs a dev app (fixtures are never served by a production build) and a bank covering r028.
 *   (set -a; . <stack dir>/stack.env; set +a; E2E_BASE_URL=http://localhost:3150 npx tsx scripts/eligibility-surfaces-http-test.ts)
 */
import { createClient } from '@supabase/supabase-js'
import { Client } from 'pg'
import { createStudent, makeCheck } from './lib/e2eSession'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || process.env.SUPABASE_DB_HOST !== '127.0.0.1') throw new Error('Local stack only: source its stack.env.')
const { check, finish } = makeCheck()
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const today = new Date().toISOString().slice(0, 10)
const addDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
type Student = Awaited<ReturnType<typeof createStudent>>

const exec = async (st: Student, id: string) => st.s.json(`/api/tasks/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'execution', execution: 'completed', actualDurationMinutes: 30, expectedRevision: Number((await admin.from('plan_blocks').select('revision').eq('id', id).single()).data?.revision) }) })

async function main() {
  const owner = new Client({ host: '127.0.0.1', port: Number(process.env.SUPABASE_DB_PORT), user: 'postgres', database: 'postgres' })
  await owner.connect()
  const made: string[] = []
  const rights = (on: boolean) => owner.query(`update public.content_rights set revoked_at = ${on ? 'null' : 'now()'} where reference = 'synthetic fixture content'`)
  try {
    const st = await createStudent(admin, 'surf', { onboard: true, register: id => made.push(id) })
    const cycle = (await admin.from('planning_cycles').select('id').eq('user_id', st.id).eq('status', 'active').single().throwOnError()).data!.id as string
    await admin.from('planning_cycles').update({ starts_at_local: addDays(-1), ends_at_local: addDays(6), starts_at: new Date(Date.now() - 86_400_000).toISOString(), ends_at: new Date(Date.now() + 6 * 86_400_000).toISOString() }).eq('id', cycle).throwOnError()
    await admin.from('plan_blocks').delete().eq('cycle_id', cycle).throwOnError()
    const ids = ['a', 'b', 'c', 'd', 'e'].map(c => `surf-${st.id.slice(0, 8)}-${c}`)
    await admin.from('plan_blocks').insert(ids.map((id, i) => ({ id, user_id: st.id, cycle_id: cycle, title: `Income statement ${i}`, detail: 'd', task_type: 'study', origin: 'planner', priority: 'core', placement: 'day_preferred', execution: 'not_started',
      local_date: today, day: today, duration_minutes: 30, duration: '30', created_by: 'algorithm', learning_objective: 'Objective', suggested_approach: 'Approach', completion_meaning: 'Done when', lm_id: 'r028', outcome_id: `r028-${'abcde'[i]}` }))).throwOnError()
    for (const id of ids) await exec(st, id)

    const preflight = async (body: Record<string, unknown>) => (await st.s.post('/api/tests/preflight', body)).body
    const attempts = async () => (await admin.from('assessment_attempts').select('id', { count: 'exact', head: true }).eq('user_id', st.id)).count
    const surfaces = async () => ({
      servable: ((await (await st.s.req('/api/health?ready=1', { headers: { authorization: `Bearer ${process.env.HEALTHCHECK_SECRET}` } })).json()) as any).config.servableQuestions as number,
      weekly: (await preflight({ kind: 'weekly' })).decision,
      reading: (await preflight({ kind: 'reading', readingId: 'r028' })).decision,
      item: (await preflight({ kind: 'practice', mode: 'adaptive_item', readingId: 'r028' })).adaptiveItem,
      adaptive: (await preflight({ kind: 'practice', mode: 'adaptive', readingId: 'r028' })).adaptive,
    })
    const brief = (s: Awaited<ReturnType<typeof surfaces>>) => JSON.stringify({ servable: s.servable, weekly: [s.weekly?.state, s.weekly?.deliverable], reading: [s.reading?.state, s.reading?.deliverable], item: s.item?.state, adaptive: [s.adaptive?.state, s.adaptive?.ok] })
    const none = (s: Awaited<ReturnType<typeof surfaces>>) => s.servable === 0 && s.weekly?.deliverable === 0 && s.reading?.deliverable === 0 && s.item?.state !== 'start' && s.adaptive?.state !== 'start'

    await rights(false)
    const off = await surfaces()
    check('rights withdrawn: the count, weekly and reading previews and both adaptive previews all offer nothing', none(off), brief(off))
    const starts = [
      await st.s.post('/api/tests/start', { kind: 'weekly' }),
      await st.s.post('/api/tests/start', { kind: 'reading', readingId: 'r028' }),
      await st.s.post('/api/tests/start', { kind: 'practice', mode: 'adaptive_item', readingId: 'r028', requestKey: 'surf-item-off' }),
      await st.s.post('/api/tests/start', { kind: 'practice', mode: 'adaptive', readingId: 'r028', requestKey: 'surf-adap-off' }),
    ]
    // Item-by-item practice answers with a run that is already over for lack of questions; the other three refuse. None delivers a question.
    const runIds = ((await admin.from('adaptive_item_runs').select('id').eq('user_id', st.id)).data ?? []).map(r => r.id as string)
    const steps = (await admin.from('adaptive_item_steps').select('item_id').in('run_id', runIds).throwOnError()).data ?? []
    check('and no start delivers a question: papers are refused, item-by-item practice ends at once for lack of questions', [0, 1, 3].every(n => starts[n].body?.ok !== true) && starts[2].body?.status === 'finished_shortage' && steps.length === 0 && (await attempts()) === 0,
      `${starts.map(r => `${r.status}:${r.body?.code ?? r.body?.status}`).join()} attempts ${await attempts()} questions ${steps.length}`)

    await rights(true)
    const on = await surfaces()
    check('restored: the same surfaces offer questions again', on.servable > 0 && on.weekly?.state === 'start' && on.weekly.deliverable > 0 && on.reading?.deliverable > 0 && on.item?.state === 'start', brief(on))

    // A finished paper, then its repair and re-check, to reach the fifth surface.
    const started = await st.s.post('/api/tests/start', { kind: 'weekly' })
    const attemptId = started.body.attemptId as string
    for (const i of (await st.s.json(`/api/tests/attempt/${attemptId}`)).body.items as { id: string }[]) {
      const key = Number((await admin.from('assessment_items').select('key_index').eq('id', i.id).single()).data!.key_index)
      await st.s.post(`/api/tests/attempt/${attemptId}/answer`, { itemId: i.id, selectedOptionIndex: (key + 1) % 3, confidence: 'high', activeSeconds: 5, interruptedSeconds: 0 })
    }
    await st.s.post(`/api/tests/attempt/${attemptId}/submit`, {})
    const result = async () => JSON.stringify((await st.s.json(`/api/tests/attempt/${attemptId}/result`)).body.result?.score ?? null) + JSON.stringify((await admin.from('evidence_events').select('validity, evidence_state').eq('attempt_id', attemptId).order('item_id')).data)
    const scored = await result()
    const prepared = await st.s.post('/api/diagnostic/repair/preview', { attemptId })
    const accepted = await st.s.post('/api/diagnostic/repair/accept', { proposalId: prepared.body.proposalId, idempotencyKey: `surf-${st.id}` })
    const repairs = ((await admin.from('plan_blocks').select('id, repair_thread_id').in('id', accepted.body.taskIds ?? []).eq('task_type', 'repair')).data ?? [])
    for (const t of repairs) await exec(st, t.id as string)
    const threads = [...new Set(repairs.map(t => t.repair_thread_id as string))]
    // Time-shift: the repairs were finished five days ago, so the check is due today. The spacing rule itself is untouched.
    await admin.from('task_events').update({ created_at: new Date(Date.now() - 5 * 86_400_000).toISOString() }).in('task_id', repairs.map(t => t.id)).eq('event_type', 'completed')
    await admin.from('repair_threads').update({ next_recheck_due_at: new Date(Date.now() - 86_400_000).toISOString() }).in('id', threads)
    let checkTask = (await admin.from('plan_blocks').select('id').eq('user_id', st.id).eq('task_type', 'recheck').is('cancelled_at', null)).data?.[0]?.id as string | undefined
    if (checkTask) await admin.from('plan_blocks').update({ local_date: today, day: today }).eq('id', checkTask)
    else checkTask = (await st.s.post('/api/diagnostic/repair/check', { threadIds: threads, idempotencyKey: `surf-check-${st.id}` })).body?.checkTaskId
    const open = (await preflight({ kind: 'repair', checkTaskId: checkTask })).decision
    check('with the bank cleared the re-check can start', open?.state === 'start' && open.deliverable > 0, JSON.stringify({ checkTask: !!checkTask, repairs: repairs.length, state: open?.state, deliverable: open?.deliverable }))

    await rights(false)
    const before = await attempts()
    const shut = (await preflight({ kind: 'repair', checkTaskId: checkTask })).decision
    const refused = await st.s.post('/api/tests/start', { kind: 'repair', checkTaskId: checkTask })
    check('rights withdrawn: the re-check offers nothing and does not start', shut?.deliverable === 0 && refused.body?.ok !== true && (await attempts()) === before, JSON.stringify({ state: shut?.state, deliverable: shut?.deliverable, code: refused.body?.code }))
    check('and the finished result and its evidence are exactly as they were', (await result()) === scored)
  } finally {
    await rights(true)
    for (const id of made) await admin.auth.admin.deleteUser(id)
    await owner.end()
  }
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
