/**
 * Who can make a question reach a student, on the isolated local stack. First it does what an automated loader does (its own account, the reviewer role,
 * cleared batch rights, a passing validation, approval through the real reviewer commands, all with the service key) and expects NOTHING to become
 * eligible. Then the database owner authorises a person and records rights, and the exact version they approved does. Local stack only.
 *   (set -a; . <stack dir>/stack.env; set +a; node scripts/content-eligibility-db-test.cjs)
 */
const { createClient } = require('@supabase/supabase-js')
const { Client } = require('pg')

const url = process.env.NEXT_PUBLIC_SUPABASE_URL
if (process.env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url ?? '') || process.env.SUPABASE_DB_HOST !== '127.0.0.1') throw new Error('Local stack only: source its stack.env.')
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
let passed = 0, failed = 0
const check = (n, ok, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const must = async q => { const r = await q; if (r.error) throw new Error(r.error.message); return r.data }
const tag = `elig${Date.now().toString(36)}`

async function main() {
  const owner = new Client({ host: '127.0.0.1', port: Number(process.env.SUPABASE_DB_PORT), user: process.env.SUPABASE_DB_USER || 'postgres', password: process.env.SUPABASE_DB_PASSWORD, database: 'postgres' })
  await owner.connect()
  const users = [], items = []
  const account = async name => {
    const email = `${tag}-${name}@example.invalid`
    const user = (await must(admin.auth.admin.createUser({ email, email_confirm: true }))).user; users.push(user.id)
    await must(admin.from('profiles').upsert({ id: user.id }))
    await must(admin.from('user_roles').upsert({ user_id: user.id, role: 'diagnostic_reviewer' }, { onConflict: 'user_id,role' }))   // the loader's own move
    const link = await must(admin.auth.admin.generateLink({ type: 'magiclink', email }))
    const session = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false } })
    await must(session.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: 'magiclink' }))
    return { id: user.id, session }
  }
  try {
    const manifest = (await owner.query('select id from public.curriculum_manifests order by id limit 1')).rows[0]?.id ?? (await owner.query('select distinct manifest_id as id from public.curriculum_concepts limit 1')).rows[0]?.id
    const outcome = (await owner.query('select l.id, l.reading_id, r.topic_id from public.reading_los l join public.curriculum_readings r on r.id = l.reading_id order by l.id limit 1')).rows[0]
    const concept = (await owner.query("insert into public.curriculum_concepts (id, manifest_id, topic, reading, module, los, name, importance, lm_id, verification_status, scope_notes) values (gen_random_uuid(),$1,$2,$3,$3,$4,$5,'core',$3,'pending','Eligibility fixture scope') returning id", [manifest, outcome.topic_id, outcome.reading_id, outcome.id, tag])).rows[0].id
    await owner.query('insert into public.concept_outcome_map (concept_id, outcome_id, approximate) values ($1,$2,false)', [concept, outcome.id])
    const batchOf = async mode => (await must(admin.from('item_batches').insert({ request_key: `${tag}-${mode}`, label: `eligibility ${mode}`, manifest_id: manifest, curriculum_version: '2027', source_provenance: { mode }, rights_status: 'cleared', rights_ref: 'asserted-by-a-script', prompt_version: 'x', status: 'complete', requested_count: 1 }).select('id').single())).id
    const batch = await batchOf('authored'), previewBatch = await batchOf('tester_preview')
    let seq = 0
    /** A verified candidate with a passing validation, inserted with the service key as the loader does. */
    const candidate = async ({ provenance = 'reference-2027', inBatch = batch } = {}) => {
      const id = `${tag}-${++seq}`; items.push(id)
      const family = (await owner.query("insert into public.item_families (family_key, note, construction_status) values ($1,'eligibility fixture','confirmed') returning id", [id])).rows[0].id
      await must(admin.from('assessment_items').insert({ id, lm_id: outcome.reading_id, learning_objective: 'x', verification_intent: 'x', difficulty: 1, stem: `Eligibility fixture ${id}: which statement follows when the stated assumption holds in this worked example?`,
        options: ['A', 'B', 'C'], key_index: 0, per_option_feedback: { 0: 'Because the working holds.', 1: 'Wrong because the assumption is ignored.', 2: 'Wrong because the direction is reversed.' }, provenance, review_status: 'verified', concept_id: concept, outcome_id: outcome.id,
        item_card: { solution: 'Worked solution long enough to count as a real explanation of the answer.', distractorDiagnoses: [{ optionIndex: 1, errorType: 'concept', diagnosis: 'ignores the assumption' }, { optionIndex: 2, errorType: 'concept', diagnosis: 'reverses the direction' }] },
        item_version: 1, family_id: family, cognition: 'apply', item_form: 'scenario', intended_difficulty: 'standard', generator_model: 'script', batch_id: inBatch }))
      await must(admin.from('item_validations').insert([{ item_id: id, reviewer_role: 'editorial_verifier', status: 'PASS', defect_codes: [], detail: { gate: 'editorial', detail: 'asserted by a script' }, item_version: 1 }, { item_id: id, reviewer_role: 'editorial_verifier', status: 'PASS', defect_codes: [], detail: { gate: 'verdict', detail: 'asserted by a script' }, item_version: 1 }]))
      return id
    }
    const approve = async (who, id) => {
      await must(who.session.rpc('confirm_item_difficulty', { p_item_id: id, p_expected_version: 1, p_level: 'standard', p_rationale: 'a level for the exact version' }))
      const r = await must(who.session.rpc('decide_item_review', { p_item_id: id, p_expected_version: 1, p_decision: 'approve', p_note: 'approve', p_ack_disagreement: false }))
      if (!r.ok) throw new Error(`approve ${id}: ${JSON.stringify(r)}`)
    }
    const eligible = async (id, view = 'student_eligible_items') => (await must(admin.from(view).select('id').eq('id', id))).length === 1
    const defects = async (fn, args) => (await owner.query(`select * from public.${fn}(${args.map((_, i) => `$${i + 1}`).join(',')})`, args)).rows
    const student = (await account('student')).id

    console.log('\nAn automated loader: its own account, the reviewer role, "cleared" rights, a passing validation and a real approval')
    const bot = await account('bot')
    const scope = (await owner.query('select name, scope_notes, manifest_id from public.curriculum_concepts where id = $1', [concept])).rows[0]
    const signed = await must(bot.session.rpc('decide_concept_signoff', { p_concept: concept, p_decision: 'verify', p_expected_hash: require('node:crypto').createHash('sha256').update(`${scope.name}\n${scope.scope_notes ?? ''}\n\n${scope.manifest_id}`).digest('hex'), p_rationale: 'scope signed off by a script', p_request_key: null }))
    if (!signed.ok) throw new Error(`concept sign-off: ${JSON.stringify(signed)}`)
    const loaded = await candidate(), previewed = await candidate({ provenance: 'reference-2027-preview', inBatch: previewBatch })
    await approve(bot, loaded); await approve(bot, previewed)
    check('the reviewer command accepted it (the item reads "reviewed")', (await must(admin.from('assessment_items').select('review_status').eq('id', loaded).single())).review_status === 'reviewed')
    check('it is NOT eligible for a student', !(await eligible(loaded)))
    check('nor is the preview-loader item', !(await eligible(previewed)))
    check('reservation refuses it by name', JSON.stringify(await defects('paper_item_defects', [student, [loaded], false])).includes('NO_APPROVAL'))

    console.log('\nThe service key cannot promote itself')
    const unapproved = await candidate()
    const forged = await Promise.all([
      admin.from('content_reviewers').insert({ user_id: bot.id, attestation: 'me' }),
      admin.from('content_rights').insert({ batch_id: batch, reference: 'me', confirmed_by: bot.id }),
      admin.from('item_review_decisions').insert({ item_id: unapproved, item_version: 1, decision: 'approve', reviewer_id: bot.id, note: 'forged' }),
    ])
    check('it cannot write the reviewer register', !!forged[0].error)
    check('it cannot write a rights confirmation', !!forged[1].error)
    check('it cannot insert an approval row directly', /permission denied/i.test(forged[2].error?.message ?? ''), forged[2].error?.message ?? 'inserted')
    const signedIn = await bot.session.from('content_reviewers').insert({ user_id: bot.id, attestation: 'me' })
    check('nor can a signed-in reviewer account', !!signedIn.error)

    console.log('\nThe owner authorises a person and records the rights')
    const person = await account('person'), fixtureReviewer = await account('fixture')
    await owner.query("insert into public.content_reviewers (user_id, kind, attestation) values ($1,'human','Named reviewer, authorised for this test'), ($2,'test_fixture','fixture reviewer')", [person.id, fixtureReviewer.id])
    const good = await candidate(); await approve(person, good)
    check('approved by the person but rights not confirmed: not eligible', !(await eligible(good)))
    await owner.query('insert into public.content_rights (batch_id, reference, confirmed_by) values ($1,$2,$3)', [batch, 'signed permission ref 1', person.id])
    check('approved and rights confirmed: eligible', await eligible(good))
    const accepted = JSON.stringify(await defects('paper_item_defects', [student, [good], false]))
    check('reservation accepts it (no defect listed)', accepted === '[{"paper_item_defects":[]}]', accepted)
    check('the loader\'s approval still does not count, even with rights confirmed for its batch', !(await eligible(loaded)))
    const stillPreview = await candidate({ provenance: 'reference-2027-preview' }); await approve(person, stillPreview)
    const inPreviewBatch = await candidate({ inBatch: previewBatch }); await approve(person, inPreviewBatch)
    await owner.query('insert into public.content_rights (batch_id, reference, confirmed_by) values ($1,$2,$3)', [previewBatch, 'ref 2', person.id])
    check('preview provenance stays ineligible even when a person approves it', !(await eligible(stillPreview)) && !(await eligible(inPreviewBatch)))
    const fixture = await candidate({ provenance: 'fixture-bank' }); await approve(person, fixture)
    const asFixture = await candidate({ provenance: 'fixture-bank' }); await approve(fixtureReviewer, asFixture)
    check('a fixture question approved by a person is not eligible', !(await eligible(fixture)))
    check('a fixture question is eligible only in a database that has a fixture reviewer', await eligible(asFixture))
    const nonFixtureByFixture = await candidate(); await approve(fixtureReviewer, nonFixtureByFixture)
    check('a fixture reviewer cannot clear real content', !(await eligible(nonFixtureByFixture)))

    console.log('\nStaff commands check the caller at their own boundary')
    {
      const target = await candidate()
      const pupil = await account('pupil')
      await must(admin.from('user_roles').delete().eq('user_id', pupil.id))   // an ordinary student
      const anon = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false } })
      const calls = who => [
        who.rpc('decide_item_review', { p_item_id: target, p_expected_version: 1, p_decision: 'approve', p_note: 'x', p_ack_disagreement: false }),
        who.rpc('confirm_item_difficulty', { p_item_id: target, p_expected_version: 1, p_level: 'standard', p_rationale: 'x' }),
        who.rpc('edit_item', { p_item_id: target, p_expected_version: 1, p_patch: {}, p_note: 'x' }),
        who.rpc('set_item_holdout', { p_family_id: null, p_item_id: target, p_held_out: true, p_reason: 'x' }),
        who.rpc('decide_concept_signoff', { p_concept: concept, p_decision: 'verify', p_expected_hash: 'x', p_rationale: 'x', p_request_key: null }),
      ]
      const refused = r => !!r.error || r.data?.ok === false
      const asPupil = await Promise.all(calls(pupil.session)), asAnon = await Promise.all(calls(anon))
      check('an ordinary student is refused every content command', asPupil.every(refused), JSON.stringify(asPupil.map(r => r.error?.message ?? r.data?.code)))
      check('so is a signed-out caller', asAnon.every(refused), JSON.stringify(asAnon.map(r => r.error?.message ?? r.data?.code)))
      check('and none of them changed the item', (await must(admin.from('assessment_items').select('review_status, held_out, item_version').eq('id', target).single())).review_status === 'verified')
      const second = await account('second')
      await owner.query("insert into public.content_reviewers (user_id, kind, attestation) values ($1,'human','second reviewer')", [second.id])
      for (const who of [person, second]) await must(who.session.rpc('confirm_item_difficulty', { p_item_id: target, p_expected_version: 1, p_level: 'standard', p_rationale: 'a level for the exact version' }))
      const stale = await must(person.session.rpc('decide_item_review', { p_item_id: target, p_expected_version: 7, p_decision: 'approve', p_note: 'x', p_ack_disagreement: false }))
      check('a decision on a version the reviewer did not see is refused', stale.ok === false, JSON.stringify(stale))
      const both = await Promise.all([person, second].map(who => who.session.rpc('decide_item_review', { p_item_id: target, p_expected_version: 1, p_decision: 'approve', p_note: 'concurrent', p_ack_disagreement: false })))
      const receipts = (await owner.query('select reviewer_id from public.item_review_decisions where item_id = $1', [target])).rows
      check('two people approving at once leave one recorded decision, naming who made it', receipts.length === 1 && [person.id, second.id].includes(receipts[0].reviewer_id), `${receipts.length} ${JSON.stringify(both.map(r => r.data?.code ?? r.data?.repeated ?? r.error?.message))}`)
    }

    console.log('\nAn invitation that is revoked takes the staff powers with it (invite-only)')
    {
      const staff = await account('staff'), email = `${tag}-staff@example.invalid`
      const target = await candidate()
      const level = () => staff.session.rpc('confirm_item_difficulty', { p_item_id: target, p_expected_version: 1, p_level: 'standard', p_rationale: 'a level for the exact version' })
      await owner.query("update public.beta_settings set value = 'invite_only' where key = 'admission'")
      try {
        await owner.query("insert into public.beta_invitations (email, role, status, accepted_user_id, expires_at) values ($1,'reviewer','accepted',$2, now() + interval '7 days')", [email, staff.id])
        check('an invited reviewer can act', (await level()).data?.ok === true)
        await owner.query("update public.beta_invitations set status = 'revoked' where accepted_user_id = $1", [staff.id])
        const after = await level()
        check('revoked: the command refuses them, although the role row is still there', after.data?.ok === false && after.data?.code === 'FORBIDDEN', JSON.stringify(after.data ?? after.error?.message))
        const approval = await staff.session.rpc('decide_item_review', { p_item_id: target, p_expected_version: 1, p_decision: 'approve', p_note: 'x', p_ack_disagreement: false })
        check('...and they can no longer approve', approval.data?.ok === false && (await owner.query("select 1 from public.item_review_decisions where item_id = $1", [target])).rowCount === 0, JSON.stringify(approval.data ?? approval.error?.message))
        const challenge = await staff.session.rpc('resolve_item_challenge', { p_challenge_id: '00000000-0000-0000-0000-000000000000', p_resolution: 'resolved_kept' })
        check('...including resolving a challenge', /Unauthorized/.test(challenge.error?.message ?? ''), challenge.error?.message ?? 'accepted')
      } finally {
        await owner.query('delete from public.beta_invitations where accepted_user_id = $1', [staff.id])
        await owner.query("update public.beta_settings set value = 'open' where key = 'admission'")
      }
    }

    console.log('\nWithdrawal is immediate, and the same rule guards held-out content and new papers')
    const held = await candidate(); await approve(person, held)
    await owner.query('update public.assessment_items set held_out = true where id = $1', [held])
    check('held-out: in the rehearsal pool only', await eligible(held, 'rehearsal_eligible_items') && !(await eligible(held)))
    check('rehearsal reservation accepts it', !JSON.stringify(await defects('rehearsal_item_defects', [student, [held]])).includes('NO_APPROVAL'))
    await owner.query('update public.assessment_items set item_version = 2 where id = $1', [good])
    check('a changed version needs a new approval', !(await eligible(good)))
    await owner.query('update public.assessment_items set item_version = 1 where id = $1', [good])
    await owner.query('update public.content_rights set revoked_at = now() where batch_id = $1', [batch])
    check('rights withdrawn: neither pool has it', !(await eligible(good)) && !(await eligible(held, 'rehearsal_eligible_items')))
    check('...and rehearsal reservation refuses it', JSON.stringify(await defects('rehearsal_item_defects', [student, [held]])).includes('NO_APPROVAL'))
    await owner.query('update public.content_rights set revoked_at = null where batch_id = $1', [batch])
    await owner.query('update public.content_reviewers set revoked_at = now() where user_id = $1', [person.id])
    check('reviewer withdrawn: not eligible', !(await eligible(good)))

    console.log('\nA reviewer deletes their account')
    {
      const leaver = await account('leaver'), email = `${tag}-leaver@example.invalid`
      await owner.query("insert into public.content_reviewers (user_id, kind, attestation) values ($1,'human','ATTEST-leaver, named for this test')", [leaver.id])
      const before = await candidate(), after = await candidate()
      await approve(leaver, before)
      await owner.query('insert into public.content_rights (item_id, reference, confirmed_by) values ($1,$2,$3)', [before, 'ref 3', leaver.id])
      await must(admin.auth.admin.deleteUser(leaver.id))
      // Their browser still holds a token that has not expired yet.
      const tried = await leaver.session.rpc('decide_item_review', { p_item_id: after, p_expected_version: 1, p_decision: 'approve', p_note: 'x', p_ack_disagreement: false })
      const levelled = await leaver.session.rpc('confirm_item_difficulty', { p_item_id: after, p_expected_version: 1, p_level: 'standard', p_rationale: 'x' })
      check('the deleted account can decide nothing, even with its unexpired token', (!!tried.error || tried.data?.ok === false) && (!!levelled.error || levelled.data?.ok === false) && (await owner.query('select 1 from public.item_review_decisions where item_id = $1', [after])).rowCount === 0, JSON.stringify([tried.data ?? tried.error?.message, levelled.data ?? levelled.error?.message]))
      // What is left that names them: every public table, searched for the account id, the address and the attestation.
      const left = []
      for (const { table_name } of (await owner.query("select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1")).rows) {
        const n = Number((await owner.query(`select count(*) from public.${table_name} t where t::text like any($1)`, [[`%${leaver.id}%`, `%${email}%`, '%ATTEST-leaver%']])).rows[0].count)
        if (n) left.push(table_name)
      }
      const expected = ['content_reviewers', 'content_rights', 'item_difficulty_reviews', 'item_review_decisions', 'item_revisions', 'item_validations']
      check(`what remains naming them is exactly the audit trail: ${left.join(', ')}`, left.join() === expected.join(), left.join())
      check('and what they approved before leaving still counts until the owner revokes the registration', await eligible(before))
      await owner.query('update public.content_reviewers set revoked_at = now() where user_id = $1', [leaver.id])
      check('revoking it withdraws their approvals', !(await eligible(before)))
      users.push(leaver.id)   // owned register rows are removed below
    }
  } catch (e) { failed++; console.log(`  ✗ stopped: ${e.message}`) } finally {
    // Owned rows only, by id; the stack itself is disposable.
    await owner.query('delete from public.content_rights where confirmed_by = any($1)', [users]).catch(() => {})
    await owner.query('delete from public.content_reviewers where user_id = any($1)', [users]).catch(() => {})
    for (const t of ['item_review_decisions', 'item_validations', 'item_difficulty_reviews']) await owner.query(`delete from public.${t} where item_id = any($1)`, [items]).catch(() => {})
    await owner.query('delete from public.assessment_items where id = any($1)', [items]).catch(() => {})
    for (const id of users) await admin.auth.admin.deleteUser(id).catch(() => {})
    await owner.end()
  }
  console.log('\nThe preview loader is fenced to a loopback stack')
  const fake = require('node:path').join(require('node:os').tmpdir(), `${tag}.env`)
  require('node:fs').writeFileSync(fake, 'NEXT_PUBLIC_SUPABASE_URL=https://exampleprojectref.supabase.co\nSUPABASE_SERVICE_ROLE_KEY=not-a-key\nNEXT_PUBLIC_SUPABASE_ANON_KEY=not-a-key\n')
  const run = require('node:child_process').spawnSync(process.execPath, [require('node:path').join(__dirname, 'load-production-preview-bank.cjs'), `--env-file=${fake}`, '--confirm-target=exampleprojectref'], { encoding: 'utf8', timeout: 20000 })
  check('a hosted target is refused, even when named and confirmed', run.status !== 0 && /refuses every hosted project/.test(run.stderr), run.stderr.slice(0, 200))
  require('node:fs').rmSync(fake, { force: true })
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
main()
