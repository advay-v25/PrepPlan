-- Read-only inventory of the question bank and of what has been delivered from it. Aggregates and question ids only: no question text, no names,
-- no addresses, no account ids. Works before and after 20270219. Run it with psql, which prints every block (a web SQL editor shows only the last):
--   psql "host=<db host> port=<port> dbname=postgres user=<db user> sslmode=verify-full sslrootcert=<CA file>" -f docs/release/content-inventory.sql
-- (psql asks for the password, so it is never written into a file or the shell history.)
--
-- "Preview cohort" = questions carrying ANY mark scripts/load-production-preview-bank.cjs leaves: its provenance, its batch mode, or its approval
-- note (which also catches drafts that existed before it ran). It is the candidate cohort, not proof of who loaded them.
-- What this cannot see: deliveries to accounts since deleted (they are removed with the account), questions since deleted, a load made by some
-- other tool that left none of the three marks, and "seen" for papers from before per-question progress was recorded.
-- "test-like address" is a lead from the address's domain, not proof that an account is not a real person.
begin transaction read only;

-- 1. Every question by origin, rights, review state and what the approving account of its current version looks like.
select '1 bank' as block,
  i.provenance,
  coalesce(b.source_provenance->>'mode', case when i.batch_id is null then '(no batch)' else '(unstated)' end) as batch_mode,
  coalesce(b.rights_status, '(no batch)') as batch_rights,
  i.review_status, i.held_out,
  case
    when a.reviewer_id is null then 'no approval of this version'
    when u.email like '%@example.invalid' or u.email like '%@example.com' then 'approved by a test-like address'
    else 'approved by another account (identify it)'
  end as approval,
  count(*) as questions
from public.assessment_items i
left join public.item_batches b on b.id = i.batch_id
left join lateral (select d.reviewer_id from public.item_review_decisions d where d.item_id = i.id and d.item_version = i.item_version and d.decision = 'approve' limit 1) a on true
left join auth.users u on u.id = a.reviewer_id
group by 2, 3, 4, 5, 6, 7
order by questions desc;

-- 2. What students can be given right now.
select '2 eligible now' as block, 'routine' as pool, count(*) as eligible from public.student_eligible_items
union all select '2 eligible now', 'held-out rehearsal', count(*) from public.rehearsal_eligible_items;

-- 3. How many distinct accounts have approved questions, and how many of those look like test accounts.
select '3 approvers' as block, count(distinct d.reviewer_id) as approving_accounts,
       count(distinct d.reviewer_id) filter (where u.email like '%@example.invalid' or u.email like '%@example.com') as test_like_addresses
from public.item_review_decisions d left join auth.users u on u.id = d.reviewer_id
where d.decision = 'approve';

-- 4. Control: every question delivered in any paper, preview or not.
select '4 control: every paper delivery' as block, count(distinct f.item_id) as questions_delivered_in_papers, count(distinct t.id) as papers, count(distinct t.user_id) as accounts
from public.form_items f join public.assessment_attempts t on t.form_id = f.form_id;

-- 5. The preview cohort and which marks identify it.
with marks as (
  select i.id,
    i.provenance ilike '%preview%' as by_provenance,
    coalesce(b.source_provenance->>'mode', '') = 'tester_preview' as by_batch,
    exists (select 1 from public.item_review_decisions d where d.item_id = i.id and d.note = 'Approved for tester preview from 2027 reference bank') as by_loader_approval
  from public.assessment_items i left join public.item_batches b on b.id = i.batch_id
)
select '5 preview cohort' as block, count(*) as questions, count(*) filter (where by_provenance) as by_provenance,
       count(*) filter (where by_batch) as by_batch, count(*) filter (where by_loader_approval) as by_loader_approval
from marks where by_provenance or by_batch or by_loader_approval
having count(*) > 0;

-- 6 (summary: in the cohort or not) and 7 (each exposed cohort question). One definition of "delivered": a place in a paper, an answer with no
-- such place (older papers), or an adaptive practice step.
with cohort as (
  select i.id from public.assessment_items i left join public.item_batches b on b.id = i.batch_id
  where i.provenance ilike '%preview%' or coalesce(b.source_provenance->>'mode', '') = 'tester_preview'
     or exists (select 1 from public.item_review_decisions d where d.item_id = i.id and d.note = 'Approved for tester preview from 2027 reference bank')
), deliveries as (
  select 'paper' as channel, coalesce(t.id, f.form_id) as delivery_id, f.item_id, f.item_version as delivered_version, t.user_id,
    exists (select 1 from public.attempt_item_progress p where p.attempt_id = t.id and p.item_id = f.item_id)
      or exists (select 1 from public.assessment_responses r where r.attempt_id = t.id and r.item_id = f.item_id) as seen,
    exists (select 1 from public.assessment_responses r where r.attempt_id = t.id and r.item_id = f.item_id and r.selected_option_index is not null) as answered,
    coalesce(t.status in ('scored', 'rescored', 'partially_voided'), false) as scored
  from public.form_items f left join public.assessment_attempts t on t.form_id = f.form_id
  union all
  select 'paper', r.attempt_id, r.item_id, null, r.user_id, true, r.selected_option_index is not null, coalesce(t.status in ('scored', 'rescored', 'partially_voided'), false)
  from public.assessment_responses r join public.assessment_attempts t on t.id = r.attempt_id
  where not exists (select 1 from public.form_items f where f.form_id = t.form_id and f.item_id = r.item_id)
  union all
  select 'adaptive practice', s.run_id, s.item_id, s.item_version, n.user_id, true, s.selected_option_index is not null, s.committed_outcome is not null
  from public.adaptive_item_steps s join public.adaptive_item_runs n on n.id = s.run_id
), labelled as (
  select d.*, d.item_id in (select id from cohort) as in_preview_cohort, i.provenance, coalesce(d.delivered_version::text, 'not recorded') as version,
    case when d.user_id is null then 'reserved, no attempt yet' when u.email like '%@example.invalid' or u.email like '%@example.com' then 'test-like address' else 'other address' end as account_lead
  from deliveries d join public.assessment_items i on i.id = d.item_id left join auth.users u on u.id = d.user_id
)
select case when grouping(item_id) = 1 then '6 exposure summary' else '7 preview exposure by question' end as block,
  in_preview_cohort, channel, account_lead, item_id, version as delivered_version, provenance,
  count(distinct item_id) as questions, count(distinct delivery_id) as papers_or_runs, count(distinct user_id) as accounts,
  count(*) as reserved, count(*) filter (where seen) as seen, count(*) filter (where answered) as answered, count(*) filter (where scored) as scored
from labelled
group by grouping sets ((in_preview_cohort, channel, account_lead), (item_id, version, provenance, channel))
having grouping(item_id) = 1 or bool_and(in_preview_cohort)
order by 1, in_preview_cohort desc, item_id, channel, account_lead;

rollback;
