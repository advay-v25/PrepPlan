/**
 * docs/release/content-inventory.sql against mixed history: preview-loaded questions (each marker on its own) delivered in papers and adaptive
 * practice, beside unrelated papers that must not count as preview exposure. Throwaway loopback database; everything is rolled back.
 *   node scripts/content-inventory-db-test.cjs
 */
const crypto = require('node:crypto')
const { Client } = require('pg')
const { openStage } = require('./lib/stage.cjs')
const { runInventory } = require('./lib/contentInventory.cjs')

let passed = 0, failed = 0
const check = (n, ok, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const report = db => runInventory(db, { inTransaction: true })

async function main() {
  const stage = await openStage(['--local'])
  const db = new Client(stage.cfg.connection)
  try {
    await db.connect()
    await db.query('begin')
    await db.query('set local session_replication_role = replica')   // history from before 20270219, whose boundary now refuses such papers
    const id = () => crypto.randomUUID()
    const ins = (table, row) => db.query(`insert into ${table} (${Object.keys(row).join(',')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row))

    const empty = await report(db)
    check('on a bank with nothing preview-loaded the cohort is empty', !empty['5 preview cohort'] && !empty['7 preview exposure by question'], JSON.stringify(empty))

    const batch = id()
    await ins('public.item_batches', { id: batch, request_key: 'inv', label: 'x', manifest_id: id(), curriculum_version: '2027', source_provenance: { mode: 'tester_preview' }, prompt_version: 'x', status: 'complete', requested_count: 1 })
    const item = (itemId, extra) => ins('public.assessment_items', { id: itemId, lm_id: 'lm', learning_objective: 'o', verification_intent: 'i', stem: `SECRET STEM ${itemId}`, provenance: 'authored', review_status: 'reviewed', item_version: 2, ...extra })
    await item('P-prov', { provenance: 'reference-2027-preview' })
    await item('P-batch', { batch_id: batch })
    await item('P-note', {})
    await item('N-plain', {})
    await ins('public.item_review_decisions', { item_id: 'P-note', item_version: 1, decision: 'approve', reviewer_id: id(), note: 'Approved for tester preview from 2027 reference bank' })

    const user = async email => { const u = id(); await ins('auth.users', { id: u, email }); await ins('public.profiles', { id: u }); return u }
    const real = await user('someone@mail.test'), tester = await user('x@example.com'), bystander = await user('other@mail.test')
    const paper = async (u, status, items) => {
      const form = id(), attempt = id()
      await ins('public.assessment_forms', { id: form, blueprint_id: id() })
      for (const [i, itemId] of items.entries()) await ins('public.form_items', { form_id: form, item_id: itemId, sequence_number: i, item_version: 1 })
      await ins('public.assessment_attempts', { id: attempt, user_id: u, form_id: form, status })
      return attempt
    }
    const scored = await paper(real, 'scored', ['P-prov', 'N-plain'])
    await ins('public.attempt_item_progress', { attempt_id: scored, item_id: 'P-prov', user_id: real })
    await ins('public.assessment_responses', { attempt_id: scored, item_id: 'P-prov', user_id: real, selected_option_index: 1 })
    await paper(tester, 'ready', ['P-batch'])
    await paper(bystander, 'scored', ['N-plain'])
    const run = id()
    await ins('public.adaptive_item_runs', { id: run, user_id: real, manifest_id: id(), reading_id: 'r', request_key: 'k' })
    await ins('public.adaptive_item_steps', { run_id: run, seq: 1, item_id: 'P-note', item_version: 1, tier: 'standard', selected_option_index: 0, request_key: 'k', stem: 'SECRET', options: '[]', key_index: 0, per_option_feedback: '{}', solution: 'x' })

    const out = await report(db)
    const cohort = out['5 preview cohort']?.[0]
    check('the cohort is exactly the three preview-loaded questions, each marker counted', cohort && Number(cohort.questions) === 3 && Number(cohort.by_provenance) === 1 && Number(cohort.by_batch) === 1 && Number(cohort.by_loader_approval) === 1, JSON.stringify(cohort))

    const summary = out['6 exposure summary'] ?? []
    const of = (inCohort, channel, lead) => summary.find(r => r.in_preview_cohort === inCohort && r.channel === channel && r.account_lead === lead)
    const mine = of(true, 'paper', 'other address'), test = of(true, 'paper', 'test-like address'), adaptive = of(true, 'adaptive practice', 'other address')
    check('a scored preview delivery is reserved, seen, answered and scored', mine && Number(mine.accounts) === 1 && [mine.reserved, mine.seen, mine.answered, mine.scored].map(Number).join() === '1,1,1,1', JSON.stringify(mine))
    check('a reserved paper nobody opened is reserved only', test && [test.reserved, test.seen, test.answered, test.scored].map(Number).join() === '1,0,0,0', JSON.stringify(test))
    check('adaptive practice exposure is reported', adaptive && Number(adaptive.answered) === 1, JSON.stringify(adaptive))
    const unrelated = of(false, 'paper', 'other address')
    check('unrelated deliveries are the control, never preview exposure', unrelated && Number(unrelated.accounts) === 2 && Number(unrelated.reserved) === 2, JSON.stringify(unrelated))

    const detail = out['7 preview exposure by question'] ?? []
    check('detail names each exposed preview question with the delivered version and provenance', detail.map(r => `${r.item_id}:${r.delivered_version}`).sort().join() === 'P-batch:1,P-note:1,P-prov:1' && detail.every(r => r.provenance), JSON.stringify(detail))
    check('the overall control still counts every delivered question', Number(out['4 control: every paper delivery']?.[0]?.questions_delivered_in_papers) === 3, JSON.stringify(out['4 control: every paper delivery']))
    check('no question text, address or account id is in the output', !/SECRET|@mail\.test|@example\.com/.test(JSON.stringify(out)) && ![real, tester, bystander].some(u => JSON.stringify(out).includes(u)))
    await db.query('rollback')
  } finally { await db.end().catch(() => {}); await stage.stop() }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(e.message); process.exit(1) })
