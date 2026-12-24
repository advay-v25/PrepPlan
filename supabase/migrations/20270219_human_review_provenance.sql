-- A question reaches a student only when a person the owner has authorised approved THAT version and its content rights are confirmed.
-- Before this, any approval row counted: a loader could create its own account, give it the reviewer role and approve a whole draft bank.
-- The two registers below are written only by the database owner (SQL editor / psql). No API key, including the service key, can write them
-- or approval rows. Existing history, frozen forms and scores are not changed; what changes is which questions can be SELECTED from now on
-- and whether a newly scored answer counts as validated evidence. Nothing is registered here, so every existing question is unavailable until
-- the owner records a reviewer and the rights.

create table public.content_reviewers (
  user_id uuid primary key,                       -- no foreign key: the record of who reviewed outlives the account
  kind text not null default 'human' check (kind in ('human', 'test_fixture')),
  attestation text not null check (btrim(attestation) <> ''),   -- who this is and by what authority they review
  authorised_at timestamptz not null default now(),
  revoked_at timestamptz
);
create table public.content_rights (
  id bigint generated always as identity primary key,
  batch_id uuid,
  item_id text,
  reference text not null check (btrim(reference) <> ''),       -- where the permission to use the content is recorded
  confirmed_by uuid not null references public.content_reviewers(user_id),
  confirmed_at timestamptz not null default now(),
  revoked_at timestamptz,
  check (num_nonnulls(batch_id, item_id) = 1)
);
create index content_rights_batch on public.content_rights(batch_id) where revoked_at is null;
create index content_rights_item on public.content_rights(item_id) where revoked_at is null;

alter table public.content_reviewers enable row level security;
alter table public.content_rights enable row level security;
revoke all on public.content_reviewers, public.content_rights from public, anon, authenticated, service_role;
grant select on public.content_reviewers, public.content_rights to service_role;
-- Approvals are written only by decide_item_review (security definer), never straight into the table with an API key.
revoke insert, update, delete, truncate on public.item_review_decisions from anon, authenticated, service_role;

-- The one rule. A fixture question needs a fixture reviewer (which only a test database ever has); any other needs a person.
create view public.cleared_item_versions with (security_invoker = true) as
select distinct i.id as item_id, d.item_version
from public.assessment_items i
join public.item_review_decisions d on d.item_id = i.id and d.decision = 'approve'
join public.content_reviewers r on r.user_id = d.reviewer_id and r.revoked_at is null
  and r.kind = case when i.provenance = 'fixture-bank' then 'test_fixture' else 'human' end
left join public.item_batches b on b.id = i.batch_id
where i.provenance not ilike '%preview%'
  and coalesce(b.source_provenance->>'mode', '') <> 'tester_preview'
  and exists (select 1 from public.content_rights g join public.content_reviewers c on c.user_id = g.confirmed_by and c.revoked_at is null
              where g.revoked_at is null and (g.item_id = i.id or g.batch_id = i.batch_id));
revoke all on public.cleared_item_versions from public, anon, authenticated;
grant select on public.cleared_item_versions to service_role;

create or replace view public.student_eligible_items with (security_invoker = true) as
select i.id, i.lm_id, i.learning_objective, i.verification_intent, i.difficulty, i.stem, i.options, i.per_option_feedback, i.provenance, i.review_status,
  i.created_at, i.concept_id, i.cognition, i.item_form, i.intended_difficulty, i.item_version, i.solution_hash, i.key_index, i.item_card,
  i.semantic_fingerprint, i.generator_model, i.verifier_model, i.verified_at, i.reviewed_at, i.outcome_id, i.family_id, i.held_out, i.supersedes_item_id, i.batch_id
from public.assessment_items i
where i.review_status = 'reviewed' and i.held_out = false
  and exists (select 1 from public.cleared_item_versions k where k.item_id = i.id and k.item_version = i.item_version);

create or replace view public.rehearsal_eligible_items with (security_invoker = true) as
select i.id, i.lm_id, i.learning_objective, i.verification_intent, i.difficulty, i.stem, i.options, i.per_option_feedback, i.provenance, i.review_status,
  i.created_at, i.concept_id, i.cognition, i.item_form, i.intended_difficulty, i.item_version, i.solution_hash, i.key_index, i.item_card,
  i.semantic_fingerprint, i.generator_model, i.verifier_model, i.verified_at, i.reviewed_at, i.outcome_id, i.family_id, i.held_out, i.supersedes_item_id, i.batch_id
from public.assessment_items i
where i.review_status = 'reviewed' and i.held_out = true
  and exists (select 1 from public.cleared_item_versions k where k.item_id = i.id and k.item_version = i.item_version);

-- Reservation, the form-insert boundary and scoring use the same rule. Patched in place from the effective definitions; fails loudly on drift.
do $patch$
declare
  fn record; definition text;
begin
  for fn in select * from (values
    ('public.paper_item_defects(uuid,text[],boolean)',
     $a$not exists (select 1 from public.item_review_decisions d where d.item_id = r.id and d.item_version = r.item_version and d.decision = 'approve')$a$,
     $b$not exists (select 1 from public.cleared_item_versions k where k.item_id = r.id and k.item_version = r.item_version)$b$),
    ('public.rehearsal_item_defects(uuid,text[])',
     $a$not exists (select 1 from public.item_review_decisions d where d.item_id = r.id and d.item_version = r.item_version and d.decision = 'approve')$a$,
     $b$not exists (select 1 from public.cleared_item_versions k where k.item_id = r.id and k.item_version = r.item_version)$b$),
    ('public.form_items_boundary()',
     $a$not exists (select 1 from public.item_review_decisions d where d.item_id = new.item_id and d.item_version = v.item_version and d.decision = 'approve')$a$,
     $b$not exists (select 1 from public.cleared_item_versions k where k.item_id = new.item_id and k.item_version = v.item_version)$b$),
    ('public.finalize_assessment_attempt(uuid,text,text)',
     $a$(v_item.review_status = 'reviewed' or exists (select 1 from public.item_review_decisions d where d.item_id = v_item.id and d.decision = 'approve'))$a$,
     $b$exists (select 1 from public.cleared_item_versions k join public.assessment_items z on z.id = k.item_id and z.item_version = k.item_version where k.item_id = v_item.id)$b$)
  ) as t(signature, needle, replacement)
  loop
    definition := pg_get_functiondef(fn.signature::regprocedure);
    if strpos(definition, fn.needle) = 0 then raise exception 'Unexpected definition of %', fn.signature; end if;
    execute replace(definition, fn.needle, fn.replacement);
  end loop;
end $patch$;

-- Staff powers follow admission: revoking a reviewer's invitation (invite-only) must stop their commands too, not only their screens.
create or replace function public.is_item_reviewer() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'diagnostic_reviewer') and public.is_beta_admitted(auth.uid())
$$;
do $patch$
declare definition text; needle text := $a$select count(*) > 0 into v_is_reviewer from public.user_roles where user_id = v_user_id and role = 'diagnostic_reviewer';$a$;
begin
  definition := pg_get_functiondef('public.resolve_item_challenge(uuid,text)'::regprocedure);
  if strpos(definition, needle) = 0 then raise exception 'Unexpected resolve_item_challenge definition'; end if;
  execute replace(definition, needle, 'v_is_reviewer := public.is_item_reviewer();');
end $patch$;

notify pgrst, 'reload schema';
