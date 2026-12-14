-- A job whose worker stopped on all three attempts stayed 'sending' for good: never claimable, never reported. ADDITIVE: the claim command is replaced.
-- 'sending' is the state BEFORE the provider is called (dispatch moves a job to 'uncertain' first), so such a job was never handed over and is safe to close as failed.
create or replace function public.claim_reminder_jobs(p_limit int, p_lease_seconds int) returns setof public.reminder_jobs
language plpgsql security definer set search_path = '' as $$
begin
  update public.reminder_jobs d set status = 'failed', lease_until = null, updated_at = now(), last_error = 'the worker stopped before sending on every attempt; nothing was sent'
   where d.id in (select id from public.reminder_jobs where status = 'sending' and lease_until < now() and attempts >= 3 for update skip locked);
  return query
  update public.reminder_jobs j set status = 'sending', attempts = j.attempts + 1, lease_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
   where j.id in (select id from public.reminder_jobs where send_at <= now() and (status = 'pending' or (status = 'sending' and lease_until < now() and attempts < 3)) order by send_at limit p_limit for update skip locked)
  returning j.*;
end $$;
revoke all on function public.claim_reminder_jobs(int, int) from public, anon, authenticated;
do $$ begin if to_regrole('service_role') is not null then grant execute on function public.claim_reminder_jobs(int, int) to service_role; end if; end $$;
notify pgrst, 'reload schema';
