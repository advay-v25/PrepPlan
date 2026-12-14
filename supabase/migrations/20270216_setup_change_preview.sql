-- Preview a setup change before saving it. ADDITIVE: one new function, nothing replaced.
-- It runs the REAL save command inside a sub-transaction, reads the planning inputs that command would leave, then always rolls the sub-transaction back.
-- The preview therefore has the save's own validation, version check and refusals, and no second copy of its rules. PL/pgSQL variables survive the rollback.
create or replace function public.preview_setup_change(p_user uuid, p_step text, p_args jsonb, p_expected integer default null, p_date date default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_result jsonb; v_state jsonb;
begin
  begin
    if p_step = 'classes_finished' then
      v_result := public.set_classes_finished(p_user, (p_args->>'done')::boolean, p_date);
    elsif p_step = 'position' and (p_args ? 'revision_completed' or p_args ? 'last_mock_feeling') then
      v_result := public.onboarding_commit_position_context(p_user, p_args, p_expected);
    else
      v_result := public.onboarding_commit_step_checked(p_user, p_step, p_args, p_expected);
    end if;
    if (v_result->>'ok')::boolean then
      select jsonb_build_object(
        'profile', (select to_jsonb(x) from (select timezone, class_pattern, exam_date, max_session_minutes from public.profiles where id = p_user) x),
        'windows', coalesce((select jsonb_agg(to_jsonb(w)) from public.availability_windows w where w.user_id = p_user and w.status = 'active'), '[]'::jsonb),
        'commitments', coalesce((select jsonb_agg(to_jsonb(c)) from public.calendar_commitments c where c.user_id = p_user and c.status = 'active'), '[]'::jsonb),
        'exceptions', coalesce((select jsonb_agg(to_jsonb(e)) from public.commitment_exceptions e where e.user_id = p_user), '[]'::jsonb),
        'mocks', coalesce((select jsonb_agg(to_jsonb(m)) from public.mock_appointments m where m.user_id = p_user and m.status = 'planned'), '[]'::jsonb)
      ) into v_state;
    end if;
    raise exception using errcode = 'PV001', message = 'preview rollback';
  exception when sqlstate 'PV001' then
    null;   -- everything the command wrote is now undone
  end;
  return v_result || jsonb_build_object('state', v_state);
end $$;
revoke all on function public.preview_setup_change(uuid, text, jsonb, integer, date) from public, anon, authenticated;
do $$ begin if to_regrole('service_role') is not null then grant execute on function public.preview_setup_change(uuid, text, jsonb, integer, date) to service_role; end if; end $$;
notify pgrst, 'reload schema';
