begin;
set local lock_timeout='5s';

-- An operator can arm a sealed notification plan only when no earlier
-- notification cron can keep waking independently of the foreground runner.
do $$
begin
 if exists(select from cron.job where jobname like 'erp-comm-notification-%' and active)
  or exists(select from erp_comm_cost.notification_tick_plan where phase='running' and job_id is not null) then
  raise exception 'Stop and inspect the old signed notification scheduler before applying finite activation';
 end if;
end $$;

create or replace function erp_comm_cost.start_notification_tick_plan(p_plan uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare p erp_comm_cost.notification_tick_plan%rowtype;receipt uuid:=gen_random_uuid();
begin
 select * into p from erp_comm_cost.notification_tick_plan where id=p_plan for update;
 if p.id is null or p.phase<>'prepared' or p.job_id is not null
  or p.starts_at<=erp_comm_cost.notification_tick_clock()
  or not erp_comm_cost.notification_tick_work_open(p) then return false;end if;
 if not erp_comm_cost.debit_signed_notification(p.pool,receipt,'retire') then return false;end if;
 update erp_comm_cost.notification_tick_plan set phase='running',retirement_receipt=receipt where id=p.id;
 return true;
end $$;

-- A legacy private wake cannot debit or enqueue against a foreground plan.
-- Existing historical cron plans retain the original body and settings.
do $$
declare
 definition text:=pg_get_functiondef('erp_comm_cost.signed_notification_tick(uuid)'::regprocedure);
 legacy_guard constant text:=$anchor$ if p.id is null or p.phase<>'running' then return false;end if;n:=erp_comm_cost.notification_tick_clock();$anchor$;
 finite_guard constant text:=$anchor$ if p.id is null or p.phase<>'running' or p.job_id is null then return false;end if;n:=erp_comm_cost.notification_tick_clock();$anchor$;
begin
 if length(definition)-length(replace(definition,legacy_guard,''))<>length(legacy_guard) then
  raise exception 'Original private signed notification tick changed. Review the foreground plan fence against deployed source';
 end if;
 execute replace(definition,legacy_guard,finite_guard);
end $$;

-- Extend the existing service-role claim in place, preserving its ACL, all
-- original projection logic and function-level settings from either migration order.
do $$
declare
 claim_function regprocedure:='public.erp_comm_notification_tick_claim(uuid,uuid,uuid,uuid,uuid,timestamptz,text,boolean,boolean)';
 definition text:=pg_get_functiondef(claim_function);
 after_timeout constant text:=$anchor$ if (select setting::bigint from pg_settings where name='statement_timeout') not between 1 and 5000 then return null;end if;$anchor$;
 legacy_request constant text:='or q.request_id is null';
 finite_preparation constant text:=$finite$
 -- Create and debit a finite attempt only for this exact on-time capability.
 -- The plan lock serializes debit, nonce creation and the original claim below.
 if p.id is not null and p.job_id is null and q.nonce is null then
  declare v_ordinal integer:=array_position(p.nonces,p_nonce);v_hash text;
  begin
   if p.phase<>'running' or p.retirement_receipt is null or p.ticks>=p.max_ticks
    or p.deployment_id is distinct from p_deployment or p.pool is distinct from p_pool
    or p.allocation_id is distinct from p_allocation or p.until_at is distinct from p_until
    or v_ordinal is null or p_ordinary is null or p_control is null then return null;end if;
   n:=erp_comm_cost.notification_tick_clock();
   scheduled:=p.starts_at+make_interval(secs=>(v_ordinal-1)*60);
   deadline:=least(scheduled+interval '45 seconds',p.until_at);
   if n<scheduled or n>=scheduled+interval '15 seconds' or n+interval '27 seconds'>=deadline
    or p.active_until>n then return null;end if;
   v_hash:=encode(sha256(convert_to(p.tick_tokens[v_ordinal],'UTF8')),'hex');
   if p_token_sha256 is distinct from v_hash or not erp_comm_cost.notification_tick_work_open(p)
    or not erp_comm_cost.debit_signed_notification(p.pool,p_nonce,'signed_tick') then return null;end if;
   update erp_comm_cost.notification_tick_plan set ticks=ticks+1,last_at=n where id=p.id;
   insert into erp_comm_cost.notification_tick_nonce(nonce,plan_id,ordinal,token_sha256,queued_at)
    values(p_nonce,p.id,v_ordinal,v_hash,n) returning * into q;
  end;
 end if;
$finite$;
begin
 if length(definition)-length(replace(definition,after_timeout,''))<>length(after_timeout)
  or length(definition)-length(replace(definition,legacy_request,''))<>length(legacy_request) then
  raise exception 'Original signed notification claim changed. Review finite claim activation against deployed source';
 end if;
 definition:=replace(definition,after_timeout,after_timeout||finite_preparation);
 definition:=replace(definition,legacy_request,'or (p.job_id is not null and q.request_id is null)');
 execute definition;
end $$;

-- New installations must explicitly retain the existing denial of anonymous execution.
REVOKE EXECUTE ON FUNCTION erp_comm_cost.start_notification_tick_plan(uuid) FROM PUBLIC, anon;
commit;
