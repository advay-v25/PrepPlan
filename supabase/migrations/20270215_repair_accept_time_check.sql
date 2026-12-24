-- Repair follow-up acceptance checked dates but not the clock: a proposal read late could save work into time that had already passed.
-- The whole proposal is now checked against clock_timestamp(), after the locks and before any write, with the same packer the other
-- planning commands use. A replay of an already saved acceptance returns its receipt earlier in the function and never reaches this.
-- Patched in place from the effective definition; fails loudly on drift.
do $patch$
declare definition text; needle text := E'  v_today := (now() at time zone coalesce(v_cycle.timezone, ''UTC''))::date;\n';
begin
  definition := pg_get_functiondef('public.accept_repair_proposal(uuid,text)'::regprocedure);
  if strpos(definition, needle) = 0 then raise exception 'Unexpected accept_repair_proposal definition'; end if;
  execute replace(definition, needle, $guard$  declare
    v_now timestamptz := clock_timestamp();
    v_rows jsonb := coalesce(v_changes->'tasks', '[]'::jsonb)
      || case when jsonb_typeof(v_changes->'check') = 'object' then jsonb_build_array(v_changes->'check') else '[]'::jsonb end;
  begin
    v_today := (v_now at time zone coalesce(v_cycle.timezone, 'UTC'))::date;
    if exists (select 1 from jsonb_array_elements(v_rows) r where (r->>'local_date')::date < v_today)
       or public.first_unfit_day(v_user, coalesce(v_cycle.timezone, 'UTC'), v_now, v_rows, 'local_date', 'duration_minutes', '__none__', '__none__') is not null then
      return jsonb_build_object('ok', false, 'code', 'TIME_PASSED');
    end if;
  end;
$guard$);
end $patch$;
notify pgrst, 'reload schema';
