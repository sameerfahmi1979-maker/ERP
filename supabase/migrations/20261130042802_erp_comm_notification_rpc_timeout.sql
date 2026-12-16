-- PostgREST hoists statement_timeout before executing an RPC when the setting
-- is in its hoisted transaction settings. Commissioning must prove actual
-- top-level cancellation on the target Data API before opening admission.
begin;
set local lock_timeout to '2s';

alter function public.erp_comm_notification_tick_claim(
  uuid, uuid, uuid, uuid, uuid, timestamptz, text, boolean, boolean
) set statement_timeout to '5s';

alter function public.erp_comm_notification_tick_finish(uuid, uuid, boolean)
  set statement_timeout to '5s';

notify pgrst, 'reload schema';
commit;
