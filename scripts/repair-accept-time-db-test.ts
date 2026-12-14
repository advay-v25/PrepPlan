/**
 * Repair follow-up acceptance against the database clock on the isolated local stack: a late acceptance is refused whole with nothing written and the
 * student's choices still usable; a retry after a lost reply returns the original receipt even once the time has passed. Owned students, deleted by id.
 * Needs a stack with approved fixture items: node scripts/local-stack.cjs start --bank=fixture
 *   (set -a; . <stack>/stack.env; set +a; npx tsx scripts/repair-accept-time-db-test.ts)
 */
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { addDays, todayInZone, utcToZonedParts, weekdayOf } from '../src/lib/planning/studyWeek'
import { studyDayZone } from './lib/studyDayZone'

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(new globalThis.URL(URL).origin)) throw new Error('Local stack only: source its stack.env.')
const admin = createClient(URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)

async function main() {
  const { saveExam, saveRoute, savePosition, saveWeek } = await import('../src/lib/onboarding/service')
  const { generatePreview } = await import('../src/lib/onboarding/previewService')
  const { previewRepairFollowUp, acceptRepairFollowUp } = await import('../src/lib/repairs/service')
  const owned: string[] = []
  const zone = studyDayZone()

  // Two concepts, one approved item each: the fixture bank supplies them, nothing is fabricated here.
  const manifest = (await admin.from('curriculum_manifests').select('id').eq('is_active', true).single().throwOnError()).data!
  const concepts = (await admin.from('curriculum_concepts').select('id').eq('manifest_id', manifest.id).throwOnError()).data!
  const reviewed = (await admin.from('assessment_items').select('id, concept_id, key_index, item_version').eq('review_status', 'reviewed').in('concept_id', concepts.map(c => c.id)).order('id').throwOnError()).data!
  const approved = new Set((await admin.from('item_review_decisions').select('item_id, item_version').eq('decision', 'approve').in('item_id', reviewed.map(i => i.id)).throwOnError()).data!.map(d => `${d.item_id}:${d.item_version}`))
  const chosen = [...new Map(reviewed.filter(i => approved.has(`${i.id}:${i.item_version}`)).map(i => [i.concept_id, i])).values()].slice(0, 2)
  if (chosen.length < 2) throw new Error('Needs two approved fixture concepts: start the stack with --bank=fixture.')

  /** A student with a scored paper (two wrong answers) in an open week whose only study time left today ends `left` minutes from now. */
  const student = async (left: number) => {
    const email = `integ+rtime${Date.now()}${owned.length}@example.com`, password = `Pw-${randomUUID()}`
    const id = (await admin.auth.admin.createUser({ email, password, email_confirm: true })).data.user!.id; owned.push(id)
    await admin.from('profiles').upsert({ id, onboarding_status: 'not_started' }).throwOnError()
    const { data: w } = await admin.from('exam_windows').select('id').eq('year', 2027).order('window_opens', { ascending: false }).limit(1).single()
    await saveExam(id, { examWindowId: w!.id, registered: false, examDate: null, timezone: zone })
    await saveRoute(id, { prepMode: 'self_study', classPattern: 'none', recurringClasses: [], nextClass: null })
    await savePosition(id, { stage: 'starting_fresh', topicExposure: {} })
    await saveWeek(id, { availabilityMode: 'windows', windows: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startTime: '00:00', endTime: '23:59' })), commitments: [], maxSessionMinutes: 30 })
    const me = createClient(URL, ANON, { auth: { persistSession: false } })
    await me.auth.signInWithPassword({ email, password })
    const first = await generatePreview(id, { now: new Date() })
    const ok = await me.rpc('accept_onboarding_preview', { p_draft_id: first.draftId, p_expected_revision: first.revision })
    if (ok.error) throw new Error(ok.error.message)
    const today = todayInZone(zone)
    const cycle = (await admin.from('planning_cycles').update({ starts_at_local: addDays(today, -2), ends_at_local: addDays(today, 4) }).eq('user_id', id).eq('status', 'active').select('id').single().throwOnError()).data!
    await admin.from('plan_blocks').delete().eq('user_id', id).throwOnError()
    const free = async (minutes: number) => {
      await admin.from('availability_windows').delete().eq('user_id', id).throwOnError()
      await admin.from('availability_windows').insert({ user_id: id, weekday: weekdayOf(today), start_time: '00:00', end_time: clock(utcToZonedParts(new Date(), zone).minutesOfDay + minutes), status: 'active' }).throwOnError()
    }
    await free(left)
    const bp = (await admin.from('assessment_blueprints').insert({ manifest_id: manifest.id, purpose: 'weekly_cumulative', requested_scope: { fixture: true }, constraints: { fixture: true } }).select('id').single().throwOnError()).data!
    const form = (await admin.from('assessment_forms').insert({ blueprint_id: bp.id, delivery_mode: 'fixed' }).select('id').single().throwOnError()).data!
    await admin.from('form_items').insert(chosen.map((i, n) => ({ form_id: form.id, item_id: i.id, sequence_number: n + 1 }))).throwOnError()
    const attemptId = (await admin.from('assessment_attempts').insert({ user_id: id, form_id: form.id, delivery_mode: 'fixed', status: 'in_progress', attempt_kind: 'weekly', cycle_id: cycle.id }).select('id').single().throwOnError()).data!.id as string
    await admin.from('assessment_responses').insert(chosen.map(i => ({ user_id: id, attempt_id: attemptId, item_id: i.id, selected_option_index: (i.key_index + 1) % 3, is_correct: false, self_reported_confidence: 4 }))).throwOnError()
    const scored = await me.rpc('finalize_assessment_attempt', { p_attempt_id: attemptId, p_scoring_policy: '1.0', p_evidence_policy: '1.0' })
    if (scored.error) throw new Error(scored.error.message)
    const preview = async (minutes: number, overrides?: Record<string, string>) => { const p = await previewRepairFollowUp(id, { attemptId, overrides }, ago(minutes)); if (!p.ok) throw new Error(p.message); return p }
    const accept = (proposalId: string, key: string, db = me) => acceptRepairFollowUp(db, proposalId, key)
    const written = async () => ({
      blocks: (await admin.from('plan_blocks').select('id').eq('user_id', id).order('id').throwOnError()).data!.map(b => b.id as string),
      threads: (await admin.from('repair_threads').select('status').eq('user_id', id).throwOnError()).data!.map(t => t.status as string),
    })
    return { id, me, today, free, preview, accept, written }
  }
  const section = async (name: string, body: () => Promise<void>) => { console.log(`\n${name}`); try { await body() } catch (e) { failed++; console.log(`  ✗ stopped: ${(e as Error).message.slice(0, 300)}`) } }

  try {
    console.log(`Repair acceptance against the clock (zone ${zone}, today ${todayInZone(zone)})`)

    await section('Late acceptance', async () => {
      const s = await student(50)
      // Prepared an hour ago, when both 30-minute repairs still fitted today. Now only one does.
      const first = await s.preview(60)
      const keys = Object.fromEntries(first.plan.tasks.map(t => [t.key, t.local_date]))
      const old = await s.preview(60, keys)
      check('the proposal read in time placed both repairs today', old.plan.tasks.length === 2 && old.plan.tasks.every(t => t.local_date === s.today), JSON.stringify(old.plan))
      const late = await s.accept(old.proposalId, `late-${randomUUID()}`)
      const after = await s.written()
      check('the whole proposal is refused although one repair would still fit', !late.ok && late.code === 'time_passed', JSON.stringify(late))
      check('nothing is written: no task, and both repairs stay open', after.blocks.length === 0 && after.threads.length === 2 && after.threads.every(t => t === 'open'), JSON.stringify(after))
      const kept = (await admin.from('coach_proposals').select('status, proposed_changes').eq('id', old.proposalId).single().throwOnError()).data!
      check("the student's choices are still recorded and the proposal is not marked executed", kept.status === 'pending' && JSON.stringify(Object.entries(kept.proposed_changes.choices.overrides).sort()) === JSON.stringify(Object.entries(keys).sort()), JSON.stringify(kept))
      const fresh = await s.preview(0, keys)
      check('a fresh preview with the same choices places what still fits and says why the other does not', fresh.proposalId !== old.proposalId && fresh.plan.tasks.length === 1 && fresh.plan.unplaced.length === 1 && !!fresh.plan.unplaced[0].reason, JSON.stringify(fresh.plan))
      const saved = await s.accept(fresh.proposalId, `fresh-${randomUUID()}`)
      check('and the fresh one saves', saved.ok && (await s.written()).blocks.length === 1, JSON.stringify(saved))
    })

    await section('A day that has passed', async () => {
      const s = await student(120)
      const p = await s.preview(0)
      const row = (await admin.from('coach_proposals').select('proposed_changes').eq('id', p.proposalId).single().throwOnError()).data!
      // As accepted after midnight: one saved date is now yesterday.
      const tasks = row.proposed_changes.tasks.map((t: any, i: number) => i === 0 ? { ...t, local_date: addDays(s.today, -1) } : t)
      await admin.from('coach_proposals').update({ proposed_changes: { ...row.proposed_changes, tasks } }).eq('id', p.proposalId).throwOnError()
      const late = await s.accept(p.proposalId, `day-${randomUUID()}`)
      check('refused the same way, with nothing written', !late.ok && late.code === 'time_passed' && (await s.written()).blocks.length === 0, JSON.stringify(late))
    })

    await section('Lost reply, retried after the time has passed', async () => {
      const s = await student(90)
      const p = await s.preview(2)
      const key = `lost-${randomUUID()}`
      // The command commits; the reply never reaches the caller.
      const dropped = { rpc: async (...a: Parameters<typeof s.me.rpc>) => { await s.me.rpc(...a); throw new Error('connection lost') } } as unknown as typeof s.me
      const lost = await s.accept(p.proposalId, key, dropped)
      const saved = await s.written()
      check('the save is reported as unconfirmed although it succeeded', !lost.ok && lost.code === 'failed' && saved.blocks.length === p.plan.tasks.length + (p.plan.check ? 1 : 0) && saved.blocks.length > 0, JSON.stringify([lost, saved]))
      await s.free(5)
      const retry = await s.accept(p.proposalId, key)
      check('the same key returns the original receipt, not a time refusal', retry.ok && retry.replayed && JSON.stringify([...retry.taskIds].sort()) === JSON.stringify(saved.blocks), JSON.stringify(retry))
      check('and adds nothing', JSON.stringify((await s.written()).blocks) === JSON.stringify(saved.blocks))
      const other = await s.accept(p.proposalId, `other-${randomUUID()}`)
      check('a different key is told it was already accepted', !other.ok && other.code === 'already_accepted', JSON.stringify(other))
    })
  } finally {
    for (const id of owned) { const { error } = await admin.auth.admin.deleteUser(id); if (error) console.log(`  cleanup failed for ${id}: ${error.message}`) }
    console.log(`  removed ${owned.length} owned students`)
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
