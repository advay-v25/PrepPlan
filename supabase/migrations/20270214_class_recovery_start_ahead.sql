-- A reviewed class-change recovery that gives a task a clock time must still be ahead of the database clock. Without this, a proposal read past that time
-- saved a passed start, and preparing again handed the same proposal back. Acceptance and draft reuse both ask this function.
-- Patched in place from the effective definition; fails loudly on drift.
do $patch$
declare definition text; needle text := '  return null;';
begin
  definition := pg_get_functiondef('public.class_recovery_problem(uuid,uuid,timestamp with time zone)'::regprocedure);
  if strpos(definition, needle) = 0 then raise exception 'Unexpected class recovery problem definition'; end if;
  execute replace(definition, needle, $guard$  if exists (select 1 from jsonb_array_elements(d.draft_json->'moves') m where (nullif(m->>'to_starts', ''))::timestamptz < p_now) then
    return 'STALE_PROPOSAL';
  end if;
$guard$ || needle);
end $patch$;
