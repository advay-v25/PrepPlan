-- ADDITIVE grant: the Coach reads the same sitting-order rule the move command enforces, so it can say a move would break the order BEFORE offering it.
grant execute on function public.sitting_order_conflict(uuid, text, date, timestamptz, integer) to service_role;
notify pgrst, 'reload schema';
