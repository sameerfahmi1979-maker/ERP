-- Dormant recording-only Walkie-Talkie cleanup. No pool, worker, task or provider is enrolled.
begin;

create table erp_private.ptt_relay_recording_worker (
 worker_id uuid primary key,
 pool_permit uuid not null unique references erp_comm_cost.control_pool(permit_id),
 funding_permit uuid not null unique references erp_private.ptt_relay_window(funding_permit),
 valid_until timestamptz not null check (isfinite(valid_until) and valid_until<='2026-11-30T19:59:00Z'),
 review_evidence text not null check (review_evidence ~ '^sha256:[0-9a-f]{64}/ptt-recording-only$')
);

-- The funded operation may be prepared before the relay is commissioned. Only
-- this exact signed hold, same physical host and isolated scope omit SFU charges.
create function erp_private.ptt_relay_recording_funding(p_command jsonb,p_proof text,p_deployment uuid)
returns boolean language sql volatile set search_path='' as $$
 select coalesce(jsonb_typeof(p_command)='object'
 and p_command-array['op','kind','subject','maxActions','endEpoch']='{}'::jsonb
 and p_command->>'op'='budget.fundControl' and p_command->>'kind'='ptt_worker_poll'
 and length(p_command->>'subject')=36 and p_command->>'subject' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
 and jsonb_typeof(p_command->'maxActions')='number' and p_command->>'maxActions' ~ '^[1-9][0-9]{0,8}$'
 and jsonb_typeof(p_command->'endEpoch')='number' and p_command->>'endEpoch' ~ '^[0-9]{10}$'
 and exists (select from erp_comm_cost.proof p
  join erp_comm_cost.host_proof_link l using(operation_id)
  join erp_comm_cost.host_window h using(funding_permit)
  where p.operation_id=p_proof and p.scope='communications' and p.feature='ptt_live'
   and p.approval_id=h.approval_id and p_deployment=h.deployment_id and erp_comm_cost.host_window_funded(h,true)
   and h.admission_ends_at>clock_timestamp()
   and extract(epoch from least(h.ends_at,p.operational_stop_by,p.valid_until))::bigint>=
     case when p_command->>'endEpoch' ~ '^[0-9]{10}$' then (p_command->>'endEpoch')::bigint end)
 and not exists(select from erp_comm_cost.cleanup_limit where operation_id=p_proof)
 and not exists(select from erp_comm_cost.meter where operation_id=p_proof and dimension='sfu_turn')

 and exists(select from erp_comm_cost.meter m join erp_comm_cost.capacity c on c.id=m.capacity_id
  where m.operation_id=p_proof and m.dimension='storage' and c.dimension='storage'
    and c.unit='funded_ptt_recording_cleanup_storage_calls' and m.complete
    and m.upper_units>=2*case when p_command->>'maxActions' ~ '^[1-9][0-9]{0,8}$' then (p_command->>'maxActions')::numeric end)

 and (select count(distinct m.dimension)=2 from erp_comm_cost.meter m join erp_comm_cost.capacity c on c.id=m.capacity_id
  where m.operation_id=p_proof and m.dimension=c.dimension and m.dimension in ('railway','database')
    and c.unit='funded_ptt_recording_cleanup_polls' and m.complete
    and m.upper_units>=case when p_command->>'maxActions' ~ '^[1-9][0-9]{0,8}$' then (p_command->>'maxActions')::numeric end),false)
$$;

create function erp_private.ptt_relay_recording_worker_enroll()
returns trigger language plpgsql set search_path='' as $$
declare host erp_comm_cost.host_window; cp erp_comm_cost.control_pool; reserved erp_comm_cost.reservation;
begin
 if tg_op<>'INSERT' then raise sqlstate '22023' using message='Recording-only worker enrollment is immutable'; end if;
 select * into host from erp_comm_cost.host_window where funding_permit=new.funding_permit;
 select * into cp from erp_comm_cost.control_pool where permit_id=new.pool_permit;
 select * into reserved from erp_comm_cost.reservation where permit_id=new.pool_permit;
 if host.funding_permit is null or new.valid_until<=clock_timestamp()+interval '30 seconds'
  or new.valid_until>host.ends_at or new.valid_until is distinct from cp.valid_until
  or cp.kind is distinct from 'ptt_worker_poll' or cp.subject is distinct from new.worker_id::text
  or cp.enabled is not true or cp.poll_seconds not between 1 and 5
  or reserved.consumed_at is null or reserved.settled_at is not null or reserved.reserved_micros<=0
  or reserved.approval_id is distinct from host.approval_id or reserved.host_deployment_id is distinct from host.deployment_id
  or not erp_comm_cost.host_reservation_covered(reserved)
  or not erp_private.ptt_relay_recording_funding(
   jsonb_build_object('op','budget.fundControl','kind','ptt_worker_poll','subject',cp.subject,
     'maxActions',cp.max_actions,'endEpoch',extract(epoch from cp.valid_until)::bigint),reserved.operation_id,host.deployment_id)
  or not exists(select from erp_comm_cost.worker_probe_plan e join erp_comm_cost.worker_lookup_plan l using(pool)
    join erp_comm_cost.ptt_worker_fleet f on f.singleton and f.enabled
    where e.pool=new.pool_permit and e.evidence_id=new.review_evidence
    and e.max_replicas=1 and e.max_deployments=1 and f.max_instances=1
    and f.max_boots=1+e.max_restarts_per_deployment and least(e.valid_until,f.valid_until,l.valid_until)>=new.valid_until
    and erp_comm_cost.worker_recovery_funded(e.pool,new.valid_until,f.restart_seconds)
    and erp_comm_cost.worker_lookups_funded(e.pool,l.max_lookups,new.valid_until))
  or (select count(*) from erp_comm_cost.worker_launch_ticket t
    join erp_comm_cost.worker_signed_delivery s using(boot)
    where t.pool=new.pool_permit and t.deployment_id=host.deployment_id and t.until_at<=new.valid_until
    and t.attempted_at is null and s.taken_at is null)
  is distinct from (select 1+max_restarts_per_deployment from erp_comm_cost.worker_probe_plan where pool=new.pool_permit)
  or exists(select from erp_comm_cost.worker_launch_ticket t where t.pool=new.pool_permit
    and (t.deployment_id<>host.deployment_id or t.until_at>new.valid_until))
  or exists(select from erp_comm_cost.ptt_worker_boot b where b.lease_until>clock_timestamp()) then
  raise sqlstate 'PT503' using message='Signed recording-only worker funding unavailable';
 end if;
 return new;
end $$;

create trigger ptt_relay_recording_worker_immutable before insert or update or delete
 on erp_private.ptt_relay_recording_worker for each row execute function erp_private.ptt_relay_recording_worker_enroll();

alter table erp_private.ptt_worker_cycles add column recording_only boolean not null default false;
alter table erp_private.ptt_recording_uploads add column cleanup_poll_id uuid;

-- Mode and deployment survive owner admission revocation through the reserved
-- tail. No new recording is admitted here and no workers run after that tail.
create function erp_private.ptt_relay_recording_boot_valid(p_worker uuid,p_boot uuid,p_deployment uuid)
returns boolean language sql volatile set search_path='' as $$
 select exists(select from erp_private.ptt_relay_recording_worker w
  join erp_comm_cost.host_window h using(funding_permit)
  join erp_comm_cost.worker_launch_ticket t on t.pool=w.pool_permit
  join erp_comm_cost.worker_signed_delivery s using(boot)
  join erp_comm_cost.worker_probe_plan reviewed on reviewed.pool=w.pool_permit and reviewed.evidence_id=w.review_evidence
  join erp_comm_cost.control_pool cp on cp.permit_id=t.pool
  join erp_comm_cost.reservation r on r.permit_id=t.pool
  where w.worker_id=p_worker and p_boot=t.boot and p_deployment=h.deployment_id and t.deployment_id=h.deployment_id
   and t.until_at<=least(w.valid_until,reviewed.valid_until) and t.until_at>clock_timestamp() and s.taken_at is not null
   and t.delivery_id is not null and cp.enabled and cp.valid_until>clock_timestamp()
   and r.consumed_at is not null and r.settled_at is null and r.approval_id=h.approval_id
   and r.host_deployment_id=h.deployment_id and erp_comm_cost.host_window_funded(h,false)
   and erp_comm_cost.permit_prepaid_current(r.permit_id) and erp_comm_cost.host_reservation_covered(r))
$$;

create function erp_private.ptt_relay_recording_cycle_valid(p_cycle erp_private.ptt_worker_cycles)
returns boolean language sql volatile set search_path='' as $$
 select exists(select from erp_private.ptt_relay_recording_worker w
  join erp_comm_cost.host_window h using(funding_permit)
  join erp_comm_cost.ptt_worker_boot b on b.pool=w.pool_permit and b.worker=w.worker_id
  where w.worker_id=p_cycle.worker and b.boot=p_cycle.boot and p_cycle.recording_only
  and b.lease_until>clock_timestamp() and erp_private.ptt_relay_recording_boot_valid(w.worker_id,b.boot,h.deployment_id))
$$;

create function erp_private.ptt_relay_recording_rpc(p_command text,p_data jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare requested_worker uuid:=(p_data->>'worker')::uuid; requested_boot uuid:=(p_data->>'boot')::uuid;
 deployment uuid:=(p_data->>'deploymentId')::uuid; requested_poll uuid:=(p_data->>'poll')::uuid;
 deadline timestamptz; cadence integer; healthy_until timestamptz;
begin
 if not erp_private.ptt_relay_recording_boot_valid(requested_worker,requested_boot,deployment) then return jsonb_build_object('held',true);end if;
 case p_command
 when 'startWorker' then
  deadline:=erp_comm_cost.start_ptt_worker(requested_worker,requested_boot,(p_data->>'until')::timestamptz,(p_data->>'maxPolls')::integer);
  if deadline is null then return jsonb_build_object('held',true);end if;
  select cp.poll_seconds into strict cadence from erp_comm_cost.control_pool cp
  join erp_private.ptt_relay_recording_worker w on w.pool_permit=cp.permit_id where w.worker_id=requested_worker;
  return jsonb_build_object('coveredUntil',deadline,'cadenceSeconds',cadence);
 when 'tick' then
  deadline:=erp_comm_cost.take_ptt_worker_poll(requested_worker,requested_boot,requested_poll);
  if deadline is null or deadline<=clock_timestamp()+interval '30 seconds' then return jsonb_build_object('held',true);end if;
  if exists(select from erp_private.ptt_worker_cycles prior where prior.worker=requested_worker
    and not prior.completed and prior.until_at>clock_timestamp()) then
   return jsonb_build_object('coveredUntil',deadline,'busy',true);
  end if;
  insert into erp_private.ptt_worker_cycles as c(worker,boot,poll,until_at,recording_only)
  values(requested_worker,requested_boot,requested_poll,least(deadline,clock_timestamp()+interval '30 seconds'),true)
  on conflict on constraint ptt_worker_cycles_pkey do update set boot=excluded.boot,poll=excluded.poll,
   until_at=excluded.until_at,recording_only=true,recording_claimed=false,recording_blocked=false,completed=false,healthy_until=null;
  return jsonb_build_object('coveredUntil',deadline,'poll',requested_poll,'job',null);
 when 'finishTick' then
  update erp_private.ptt_worker_cycles c set completed=true,
   healthy_until=case when p_data->'healthy'='true'::jsonb and not c.recording_blocked
    then least(b.until_at,clock_timestamp()+interval '8 seconds') end
  from erp_comm_cost.ptt_worker_boot b
  where c.worker=requested_worker and b.worker=c.worker and b.boot=c.boot and c.boot=requested_boot and c.poll=requested_poll
   and not c.completed and c.until_at>clock_timestamp() and erp_private.ptt_relay_recording_cycle_valid(c)
   and (p_data->'healthy' is distinct from 'true'::jsonb or c.recording_claimed)
  returning c.healthy_until into healthy_until;
  return jsonb_build_object('ok',found,'healthy',healthy_until is not null);
 else return jsonb_build_object('held',true);
 end case;
end $$;

create function erp_private.ptt_relay_recording_worker_ready(p_until timestamptz)
returns uuid language sql volatile set search_path='' as $$
 select c.worker from erp_private.ptt_worker_cycles c
 where c.recording_only and c.completed and c.healthy_until>clock_timestamp()
 and erp_private.ptt_relay_recording_cycle_valid(c)
 and erp_comm_cost.ptt_worker_covers(c.worker,greatest(p_until,(
  select max(h.until_at) from erp_comm_cost.ptt_drain_hold h join erp_comm_cost.cleanup_resource r on r.permit_id=h.permit_id
  where h.worker=c.worker and r.closed_at is null)))
 order by c.healthy_until desc,c.worker limit 1
$$;

create function erp_private.ptt_relay_recording_stage_allowed(p_lease uuid,p_permit uuid,p_worker uuid)
returns boolean language sql volatile set search_path='' as $$
 select exists(select from erp_private.ptt_relay_grants g
  join erp_private.ptt_relay_recording_worker w using(funding_permit)
  join erp_comm_cost.host_window h using(funding_permit)
  join erp_comm_cost.reservation r on r.permit_id=p_permit
  join erp_comm_cost.proof p using(operation_id)
  join erp_comm_cost.host_proof_link l using(operation_id)
  join erp_comm_cost.cleanup_limit c using(operation_id)
  where g.lease_id=p_lease and g.role='speaker' and g.sealed_sha256 is not null and w.worker_id=p_worker
   and r.scope='communications' and r.feature='ptt_replay'
   and r.approval_id=h.approval_id and r.host_deployment_id=h.deployment_id and l.funding_permit=h.funding_permit
   and r.actor_id=g.profile_id::text and r.actor_session=g.auth_session
   and r.consumed_at is not null and r.settled_at is null and r.reserved_micros>0 and p.operational_stop_by<=w.valid_until
   and erp_comm_cost.host_reservation_covered(r) and erp_comm_cost.permit_prepaid_current(r.permit_id)
   and c.endpoint='discard_partial_upload' and c.max_resources=1 and c.max_attempts between 3 and 20
   and not exists(select from erp_comm_cost.cleanup_limit other where other.operation_id=p.operation_id and other.endpoint<>c.endpoint))
$$;

create function erp_private.ptt_relay_claim_recording_drain(p_lease uuid,p_permit uuid,p_until timestamptz)
returns void language plpgsql set search_path='' as $$
declare worker uuid;
begin
 if exists(select from erp_private.ptt_relay_grants where lease_id=p_lease and role='speaker') then
  worker:=erp_private.ptt_relay_recording_worker_ready(p_until);
  if not erp_private.ptt_relay_recording_stage_allowed(p_lease,p_permit,worker) then
   raise sqlstate 'PT503' using message='Recording-only stage funding unavailable';
  end if;
 else
  worker:=erp_private.ptt_ready_worker(p_until);
 end if;
 perform erp_comm_cost.claim_ptt_drain(worker,p_permit,p_until);
end $$;



-- The public dispatcher has no legacy endpoint-row declaration. A recording-
-- only cycle must be independent of SFU relations even during table locks.
do $preserve_provider$
declare old_definition text; legacy_definition text;
begin
 old_definition:=pg_get_functiondef('public.erp_ptt_provider_v1(text,jsonb)'::regprocedure);
 legacy_definition:=regexp_replace(old_definition,'^CREATE OR REPLACE FUNCTION public\.erp_ptt_provider_v1\(',
  'CREATE FUNCTION erp_private.ptt_legacy_provider(');
 if legacy_definition=old_definition or to_regprocedure('erp_private.ptt_legacy_provider(text,jsonb)') is not null then
  raise exception 'Unexpected legacy PTT provider predecessor';
 end if;
 execute legacy_definition;
end $preserve_provider$;

create or replace function public.erp_ptt_provider_v1(p_cmd text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if p_data->'recordingOnly'='true'::jsonb then
  return erp_private.ptt_relay_recording_rpc(p_cmd,p_data);
 end if;
 if p_cmd in ('startWorker','tick','finishTick') and exists(select from erp_private.ptt_relay_window) then
  return jsonb_build_object('held',true);
 end if;
 return erp_private.ptt_legacy_provider(p_cmd,p_data);
end $$;


-- Exact source anchors keep existing Cloudflare and private recording behavior
-- intact outside the explicitly selected transport.
do $recording_only$
declare item record; source text; pos integer;
begin
 for item in select * from (values
  ('erp_comm_cost.command(text,jsonb)',
   $old$erp_private.ptt_relay_proof(p_payload#>>'{binding,command,op}',source_op,nullif(p_payload->>'hostDeploymentId','')::uuid)$old$,
   $new$(erp_private.ptt_relay_proof(p_payload#>>'{binding,command,op}',source_op,nullif(p_payload->>'hostDeploymentId','')::uuid)
       or erp_private.ptt_relay_recording_funding(p_payload#>'{binding,command}',source_op,nullif(p_payload->>'hostDeploymentId','')::uuid))$new$,2),
  ('erp_private.ptt_ready_worker(timestamp with time zone,uuid)',
   $old$where c.completed and c.healthy_until>clock_timestamp()$old$,
   $new$where not c.recording_only and c.completed and c.healthy_until>clock_timestamp()$new$,1),
  ('erp_private.ptt_take_recording_poll(uuid)',
   $old$update erp_private.ptt_worker_cycles set recording_claimed=true where poll=p_poll and until_at>clock_timestamp()
 and not recording_claimed and not completed returning worker into claimed;$old$,
   $new$update erp_private.ptt_worker_cycles c set recording_claimed=true where poll=p_poll and until_at>clock_timestamp()
 and not recording_claimed and not completed
 and case when c.recording_only then erp_private.ptt_relay_recording_cycle_valid(c)
    else not exists(select from erp_private.ptt_relay_window) end
 returning worker into claimed;$new$,1),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$if op='pttRecording.preflight' then$old$,
   $new$if op='pttRecording.preflight' then
   if exists(select from erp_private.ptt_relay_grants source where source.lease_id=rid and source.role='speaker')
      and erp_private.ptt_relay_recording_worker_ready(clock_timestamp()+interval '4 minutes') is null then
    raise sqlstate 'PT503' using message='Signed recording-only worker unavailable';
   end if;$new$,1),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$perform erp_comm_cost.claim_ptt_drain(erp_private.ptt_ready_worker(stage.cleanup_after),p_permit,stage.cleanup_after);$old$,
   $new$perform erp_private.ptt_relay_claim_recording_drain(rid,p_permit,stage.cleanup_after);$new$,1),
  ('public.erp_ptt_recording_cleanup_v1(uuid,uuid,uuid,boolean)',
   $old$if p_done is null then worker_id:=erp_private.ptt_take_recording_poll(p_poll);end if;
 perform erp_private.ptt_lock();$old$,
   $new$perform erp_private.ptt_lock();
 if p_done is null then worker_id:=erp_private.ptt_take_recording_poll(p_poll);end if;$new$,1),
  ('public.erp_ptt_recording_cleanup_v1(uuid,uuid,uuid,boolean)',
   $old$if p_absent is not true or p_attempt is null or stage.id is null or stage.cleanup_attempt is distinct from p_attempt$old$,
   $new$if exists(select from erp_private.ptt_relay_grants g where g.lease_id=stage.lease_id and g.role='speaker')
    and not exists(select from erp_private.ptt_worker_cycles c where c.poll=p_poll and c.poll=stage.cleanup_poll_id
      and c.recording_only and c.recording_claimed and not c.completed and c.until_at>clock_timestamp()
      and erp_private.ptt_relay_recording_cycle_valid(c)
      and erp_private.ptt_relay_recording_stage_allowed(stage.lease_id,stage.permit_id,c.worker))
   then return jsonb_build_object('confirmed',false);end if;
  if p_absent is not true or p_attempt is null or stage.id is null or stage.cleanup_attempt is distinct from p_attempt$new$,1),
  ('public.erp_ptt_recording_cleanup_v1(uuid,uuid,uuid,boolean)',
   $old$cleanup_attempt=gen_random_uuid()$old$,
   $new$cleanup_attempt=gen_random_uuid(),
  cleanup_poll_id=case when exists(select from erp_private.ptt_worker_cycles x where x.poll=p_poll and x.recording_only) then p_poll end$new$,1),
  ('public.erp_ptt_recording_cleanup_v1(uuid,uuid,uuid,boolean)',
   $old$where candidate.cleanup_after<=clock_timestamp() and candidate.expires_at<=clock_timestamp() order by candidate.cleanup_after,candidate.id limit 1)$old$,
   $new$where candidate.cleanup_after<=clock_timestamp() and candidate.expires_at<=clock_timestamp()
     and (not exists(select from erp_private.ptt_relay_window)
       or erp_private.ptt_relay_recording_stage_allowed(candidate.lease_id,candidate.permit_id,worker_id))
    order by candidate.cleanup_after,candidate.id limit 1)$new$,1)
 ) patches(signature,needle,replacement,wanted)
 loop
  source:=replace(pg_get_functiondef(item.signature::regprocedure),E'\r\n',E'\n');
  pos:=(length(source)-length(replace(source,item.needle,'')))/length(item.needle);
  if pos<>item.wanted then raise exception 'Unexpected recording-only predecessor for % (%)',item.signature,item.needle;end if;
  execute replace(source,item.needle,item.replacement);
 end loop;
end $recording_only$;

alter table erp_private.ptt_relay_recording_worker enable row level security;
revoke all on erp_private.ptt_relay_recording_worker from public,anon,authenticated,service_role;
revoke all on function erp_private.ptt_legacy_provider(text,jsonb),erp_private.ptt_relay_recording_worker_enroll(),
 erp_private.ptt_relay_recording_funding(jsonb,text,uuid),
 erp_private.ptt_relay_recording_boot_valid(uuid,uuid,uuid),
 erp_private.ptt_relay_recording_cycle_valid(erp_private.ptt_worker_cycles),
 erp_private.ptt_relay_recording_rpc(text,jsonb),erp_private.ptt_relay_recording_worker_ready(timestamptz),
 erp_private.ptt_relay_recording_stage_allowed(uuid,uuid,uuid),erp_private.ptt_relay_claim_recording_drain(uuid,uuid,timestamptz)
 from public,anon,authenticated,service_role;

-- New installations must explicitly retain the existing denial of anonymous execution.
REVOKE EXECUTE ON FUNCTION public.erp_ptt_provider_v1(text,jsonb) FROM PUBLIC, anon;
commit;

