-- Continuous chat keeps actor and resource gates while using a durable cleanup
-- queue. Installing this migration registers no deployment or enabled feature.
begin;

alter table erp_private.chat_uploads
  add column manual_opened_by uuid,
  add column manual_cleanup_claimed_by uuid;

create index chat_manual_due_stages
  on erp_private.chat_uploads(coalesce(next_cleanup_at,stage_expires_at),id)
  where manual_opened_by is not null and stage_permit is not null and state<>'attached'
    and cleanup_phase is distinct from 'cleaned' and cleanup_phase is distinct from 'attention';
create index chat_manual_cleanup_attention on erp_private.chat_uploads(id)
  where manual_opened_by is not null and cleanup_phase='attention';

create table erp_private.chat_manual_cleanup_worker (
  deployment_id uuid primary key,
  last_poll_at timestamptz not null
);
alter table erp_private.chat_manual_cleanup_worker enable row level security;
revoke all on erp_private.chat_manual_cleanup_worker from public,anon,authenticated,service_role;

-- The existing attempt ledger protects both private buckets. A manual stage is
-- bound only after its exact actor/session-bound command was consumed here.
create function erp_comm_cost.bind_manual_cleanup(
  p_permit uuid,p_resource_id text,p_command jsonb,p_feature erp_comm_cost.feature
) returns void language plpgsql set search_path='' as $$
declare
  reservation erp_comm_cost.reservation;
  resource_uuid uuid;
  result jsonb;
begin
  select * into reservation from erp_comm_cost.reservation where permit_id=p_permit;
  if reservation.permit_id is null or reservation.scope<>'communications'
    or reservation.feature is distinct from p_feature
    or reservation.consumed_xid is distinct from pg_current_xact_id()
    or reservation.command_hash is distinct from sha256(convert_to(p_command::text,'UTF8'))
    or erp_comm_cost.manual_permit_current(p_permit) is not true then
    raise sqlstate 'PT503' using message='stage_cleanup_unavailable';
  end if;

  if p_feature='media_upload' and p_command->>'op'='chat.stageOpen' then
    resource_uuid:=(p_command#>>'{args,uploadId}')::uuid;
    if p_resource_id is distinct from 'erp-chat-media/'||resource_uuid::text then
      raise sqlstate 'PT503' using message='stage_cleanup_unavailable';
    end if;
  elsif p_feature='ptt_replay' and p_command->>'op'='pttRecording.bind' then
    -- PTT assigns the stage UUID while processing the bound recording command.
    if coalesce(p_resource_id,'') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
      raise sqlstate 'PT503' using message='stage_cleanup_unavailable';
    end if;
  else
    raise sqlstate 'PT503' using message='stage_cleanup_unavailable';
  end if;

  result:=erp_comm_cost.cleanup('bind_cleanup',jsonb_build_object('permitId',p_permit,
    'endpoint','discard_partial_upload','resourceId',p_resource_id));
  if result->'ok' is distinct from 'true'::jsonb then
    raise sqlstate 'PT503' using message='stage_cleanup_unavailable';
  end if;
end $$;
revoke all on function erp_comm_cost.bind_manual_cleanup(uuid,text,jsonb,erp_comm_cost.feature)
  from public,anon,authenticated,service_role;

-- In both modes publish and lease for deletion are mutually exclusive. Manual
-- mode uses the durable cleanup binding as evidence of the attachment fence.
create or replace function erp_comm_cost.release_retained_upload(p_permit uuid,p_resource_id text)
returns void language plpgsql set search_path='' as $$
declare link erp_comm_cost.cleanup_resource%rowtype; n timestamptz:=clock_timestamp();
begin
  perform 1 from erp_comm_cost.authority where singleton for update;
  select c.* into link from erp_comm_cost.cleanup_resource c
  join erp_comm_cost.reservation r on r.permit_id=c.permit_id
  left join erp_comm_cost.proof p on p.operation_id=r.operation_id
  where c.permit_id=p_permit and c.endpoint='discard_partial_upload' and c.resource_id=p_resource_id
    and (erp_comm_cost.is_manual_permit(p_permit) or
      (length(trim(p.retained_at_zero_cost_evidence))>0 and erp_comm_cost.permit_prepaid_current(r.permit_id)))
  for update of c;
  if link.retained_at is not null then return; end if;
  if link.permit_id is null or link.closed_at is not null or exists(
    select from erp_comm_cost.cleanup_attempt t where t.endpoint='discard_partial_upload' and t.resource_id=p_resource_id
  ) then raise sqlstate 'PT503' using message='retained_upload_conflict'; end if;
  update erp_comm_cost.cleanup_resource set closed_at=n,retained_at=n
  where endpoint='discard_partial_upload' and resource_id=p_resource_id;
end $$;

create or replace function erp_comm_cost.take_policy_control(p_profile bigint,p_kind text)
returns void language plpgsql set search_path='' as $$
begin
  if p_kind is null or p_kind not in ('report','block','terms') then
    raise sqlstate 'PT503' using message='policy_control_allocation_unavailable';
  end if;
  if erp_comm_cost.manual_policy_control_enabled() then
    if p_profile is distinct from erp_private.comms_actor_id() then
      raise insufficient_privilege;
    end if;
    return;
  end if;
  if erp_comm_cost.debit_control(p_kind,p_profile::text,gen_random_uuid()) is null then
    raise sqlstate 'PT503' using message='policy_control_allocation_unavailable';
  end if;
end $$;

-- Manual mode can capture a change inline in the same fenced ERP mutation.
-- Leave previous source gaps visible and keep the original slot stock for
-- finite approvals. A live slot has no civil expiry in manual mode.
alter table erp_private.comms_history_slots alter column permit drop not null;
alter table erp_private.comms_history_slots add constraint comms_history_slot_has_source
  check(permit is not null or (subject is not null and revision is not null and occurred_at is not null));

create function erp_private.comms_manual_history_enabled()
returns boolean language sql stable set search_path='' as $$
  select erp_comm_cost.manual_feature_enabled('chat') and exists(
    select from erp_private.comms_chat_gate where singleton and enabled)
$$;
revoke all on function erp_private.comms_manual_history_enabled() from public,anon,authenticated,service_role;

create or replace function erp_private.comms_slot_authorized(slot bigint)
returns boolean language plpgsql stable set search_path='' as $$
begin
  return exists(
    select from erp_private.comms_history_slots h
    join erp_comm_cost.reservation r on r.permit_id=h.permit
    join erp_comm_cost.effect_claim ec on ec.permit_id=r.permit_id and ec.effect='scope_history_slots'
    left join erp_comm_cost.proof p using(operation_id)
    join erp_comm_cost.authority au on au.singleton
    where h.id=slot and h.subject is null and r.scope='communications' and r.feature='chat'
      and r.consumed_xid is not null and au.owner_auth_id is not null
      and exists(select from erp_private.comms_chat_gate where enabled)
      and not exists(select from erp_comm_cost.pause z where z.scope=r.scope and z.feature=r.feature)
      and case when erp_comm_cost.is_manual_permit(r.permit_id) then
        h.usable_until='infinity'::timestamptz and erp_private.comms_manual_history_enabled()
      else
        r.settled_at is null and p.operation_id is not null
        and least(p.valid_until,p.operational_stop_by,h.usable_until)>clock_timestamp()
        and not exists(select from erp_comm_cost.unit_hold u join erp_comm_cost.capacity c on c.id=u.capacity_id
          where u.permit_id=r.permit_id and (not c.enabled or c.valid_until<=clock_timestamp()))
        and (r.approval_id is null and r.reserved_micros=0 or exists(select from erp_comm_cost.approval a
          where a.id=r.approval_id and a.owner_auth_id=au.owner_auth_id and a.revoked_at is null and a.ends_at>clock_timestamp()))
      end
  );
exception when undefined_table or undefined_function or undefined_column or invalid_schema_name then return false;
end $$;

create or replace function erp_private.comms_record_source(p bigint,k text,prev jsonb,nxt jsonb,disabled boolean)
returns void language plpgsql set search_path='' as $$
declare
  watch erp_private.comms_scope_watch;
  slot bigint;
  fresh bigint;
  endpoint jsonb;
  observed_at timestamptz:=clock_timestamp();
  capture_manually boolean:=false;
begin
  if prev is not distinct from nxt and not disabled then return; end if;
  if p=0 and not exists(select from erp_private.comms_scope_watch where profile_id>0) then return; end if;
  select * into watch from erp_private.comms_scope_watch where profile_id=p;
  if watch.profile_id is null or (watch.dirty and (not disabled or watch.disable_pending)) then return; end if;

  if not watch.dirty then
    capture_manually:=erp_private.comms_manual_history_enabled();
    select id into slot from erp_private.comms_history_slots
      where subject is null and usable_until>observed_at and (capture_manually or isfinite(usable_until))
      order by usable_until desc,id limit 1 for update skip locked;
    if slot is not null and not erp_private.comms_slot_authorized(slot) then slot:=null; end if;
  end if;
  fresh:=watch.revision+1;
  update erp_private.comms_scope_watch set revision=fresh,dirty=slot is null and not capture_manually,
    generation=watch.generation+disabled::integer,disable_pending=watch.disable_pending or disabled where profile_id=p;
  if disabled then
    endpoint:=erp_private.comms_scope_anchor(p);
    update erp_private.comms_scope_watch set last_disable_anchor=endpoint,last_disabled_at=observed_at where profile_id=p;
    nxt:=nxt||jsonb_build_object('endAnchor',endpoint);
  end if;
  if slot is not null then
    update erp_private.comms_history_slots set subject=p,revision=fresh,change_no=nextval('erp_private.comms_history_order'),
      kind=k,before_value=prev,after_value=nxt,occurred_at=observed_at,
      disable_generation=case when disabled then watch.generation+1 end where id=slot;
  elsif capture_manually then
    insert into erp_private.comms_history_slots(usable_until,subject,revision,change_no,kind,before_value,after_value,occurred_at,disable_generation)
      values(observed_at,p,fresh,nextval('erp_private.comms_history_order'),k,prev,nxt,observed_at,
        case when disabled then watch.generation+1 end);
  end if;
end $$;

do $history_capacity$
declare
  source text:=pg_get_functiondef('erp_private.chat_history_admin(text,jsonb,uuid)'::regprocedure);
  original constant text:='SELECT least(p.operational_stop_by,p.valid_until) INTO STRICT deadline FROM erp_comm_cost.reservation r JOIN erp_comm_cost.proof p USING(operation_id) WHERE r.permit_id=ticket;';
  replacement constant text:=$sql$IF erp_comm_cost.is_manual_permit(ticket) THEN
   deadline:='infinity'::timestamptz;
  ELSE
   SELECT least(p.operational_stop_by,p.valid_until) INTO STRICT deadline FROM erp_comm_cost.reservation r JOIN erp_comm_cost.proof p USING(operation_id) WHERE r.permit_id=ticket;
  END IF;$sql$;
begin
  if (length(source)-length(replace(source,original,'')))/length(original)<>1 then
    raise exception 'Unexpected chat history capacity predecessor';
  end if;
  execute replace(source,original,replacement);
end $history_capacity$;

create or replace function public.erp_chat_stage_open(p_upload uuid,p_actor bigint,p_session uuid,p_permit uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  u erp_private.chat_uploads;
  c erp_private.chat_conversations;
  worker_id uuid;
  deployment uuid;
  cutoff timestamptz;
  request jsonb:=jsonb_build_object('op','chat.stageOpen','args',jsonb_build_object(
    'uploadId',p_upload,'actorId',p_actor::text,'sessionId',p_session));
begin
  if p_session is null or erp_private.provider_actor_session_valid(p_actor,p_session) is not true then
    raise exception 'Session required' using errcode='42501';
  end if;
  perform erp_private.chat_take_permit(p_permit,'media_upload',p_actor,request,p_session);
  perform pg_advisory_xact_lock_shared(hashtextextended('comms-scope-v1',0));
  select * into c from erp_private.chat_conversations where id=(select conversation from erp_private.chat_uploads
    where id=p_upload and actor=p_actor and reserving_session=p_session) for update;
  select * into u from erp_private.chat_uploads where id=p_upload and actor=p_actor and reserving_session=p_session for update;
  if u.id is null or not erp_private.chat_member(c.id,p_actor) or not erp_private.chat_active(p_actor)
    or u.state='failed' or u.cleanup_phase is not null or (u.state<>'attached' and u.stage_expires_at<=clock_timestamp())
    or not exists(select from erp_private.comms_policy_versions v join erp_private.comms_policy_acceptances aa using(version)
      where v.is_current and aa.profile_id=p_actor for share of v,aa) then
    raise exception 'Upload unavailable' using errcode='PT404';
  end if;
  if c.kind='direct' then
    perform erp_private.comms_lock_pair(c.direct_low,c.direct_high);
    if erp_private.comms_pair_blocked(c.direct_low,c.direct_high) or not erp_private.chat_active(c.direct_low)
      or not erp_private.chat_active(c.direct_high) then raise exception 'Direct unavailable' using errcode='42501'; end if;
  end if;

  if u.state='reserved' then
    if u.manual_opened_by is not null or (u.stage_permit is null and erp_comm_cost.is_manual_permit(p_permit)) then
      select r.host_deployment_id into deployment from erp_comm_cost.reservation r where r.permit_id=p_permit;
      if erp_comm_cost.is_manual_permit(p_permit) is not true
        or erp_comm_cost.manual_authorization_current('media_upload',deployment) is not true
        or not exists(select from erp_private.chat_manual_cleanup_worker w where w.deployment_id=deployment
          and w.last_poll_at>clock_timestamp()-interval '2 minutes')
        or exists(select from erp_private.chat_uploads held where held.manual_opened_by is not null and held.cleanup_phase='attention') then
        raise exception 'cleanup_worker_unavailable' using errcode='PT503';
      end if;
      if u.stage_permit is null then
        perform erp_comm_cost.bind_manual_cleanup(p_permit,'erp-chat-media/'||u.id::text,request,'media_upload');
      end if;
      update erp_private.chat_uploads set stage_permit=coalesce(stage_permit,p_permit),manual_opened_by=deployment,
        write_lease_until=least(stage_expires_at,clock_timestamp()+interval '5 minutes') where id=u.id;
    else
      cutoff:=u.stage_expires_at+interval '1 hour';
      select worker into worker_id from erp_private.chat_cleanup_worker w where (u.cleanup_worker is null or w.worker=u.cleanup_worker)
        and not exists(select from erp_private.chat_uploads held where held.cleanup_worker=w.worker and held.cleanup_phase='attention')
        and seen_at>clock_timestamp()-interval '2 minutes' and covered_until>=cutoff
        and (u.stage_permit is null or exists(select from erp_comm_cost.stage_poll_hold h
          join erp_comm_cost.control_pool cp on cp.permit_id=h.pool join erp_comm_cost.cleanup_resource cr on cr.permit_id=h.stage_permit
          where h.stage_permit=u.stage_permit and h.until_at>=cutoff and cp.subject=w.worker::text and cp.kind='chat_stage_poll'
          and cr.endpoint='discard_partial_upload' and cr.resource_id='erp-chat-media/'||u.id::text and cr.closed_at is null and cr.max_attempts>=3))
        and erp_comm_cost.chat_stage_worker_covers(worker,cutoff,case when u.stage_permit is null then 3 else 0 end)
        order by covered_until desc,worker limit 1;
      if worker_id is null then raise exception 'cleanup_worker_unavailable' using errcode='PT503'; end if;
      if u.stage_permit is null then
        perform erp_comm_cost.bind_chat_stage(p_permit,u.id,cutoff);
        perform erp_comm_cost.claim_chat_stage_window(worker_id,p_permit,cutoff);
      end if;
      update erp_private.chat_uploads set stage_permit=coalesce(stage_permit,p_permit),cleanup_worker=worker_id,
        write_lease_until=least(stage_expires_at,clock_timestamp()+interval '5 minutes') where id=u.id;
    end if;
  end if;
  return jsonb_build_object('uploadId',u.id,'bucket','erp-chat-media','path',u.id::text,'state',u.state,'stageExpiresAt',u.stage_expires_at);
end $$;

do $storage_write_fence$
declare
  source text:=pg_get_functiondef('erp_private.chat_storage_fence()'::regprocedure);
  original constant text:='OR u.stage_expires_at<=clock_timestamp() OR u.write_lease_until IS NULL';
  replacement constant text:=$sql$OR (u.manual_opened_by IS NOT NULL AND
   erp_comm_cost.manual_authorization_current('media_upload',u.manual_opened_by) IS NOT TRUE)
  OR u.stage_expires_at<=clock_timestamp() OR u.write_lease_until IS NULL$sql$;
  delete_lookup constant text:='SELECT * INTO u FROM erp_private.chat_uploads WHERE id=OLD.name::uuid FOR UPDATE;';
  delete_guard constant text:=$sql$
  IF u.manual_opened_by IS NOT NULL AND (u.state<>'failed' OR u.cleanup_phase IS DISTINCT FROM 'leased'
    OR u.cleanup_lease_until IS NULL OR u.cleanup_lease_until<=clock_timestamp()) THEN
   RAISE EXCEPTION 'Cleanup lease required' USING ERRCODE='42501';
  END IF;$sql$;
begin
  if (length(source)-length(replace(source,original,'')))/length(original)<>1
    or (length(source)-length(replace(source,delete_lookup,'')))/length(delete_lookup)<>1 then
    raise exception 'Unexpected chat Storage fence predecessor';
  end if;
  execute replace(replace(source,original,replacement),delete_lookup,delete_lookup||delete_guard);
end $storage_write_fence$;

create function public.erp_chat_stage_manual_claim(p_deployment uuid,p_attempt uuid)
returns jsonb language plpgsql security definer set search_path='' set statement_timeout='5s' as $$
declare
  u erp_private.chat_uploads;
  admission jsonb;
  observed_at timestamptz:=clock_timestamp();
  deadline timestamptz:=observed_at+interval '3 minutes';
  result jsonb;
begin
  if p_attempt is null or erp_comm_cost.manual_deployment_known(p_deployment) is not true then
    raise sqlstate 'PT503' using message='cleanup_poll_unavailable';
  end if;
  insert into erp_private.chat_manual_cleanup_worker as worker(deployment_id,last_poll_at) values(p_deployment,observed_at)
    on conflict(deployment_id) do update set last_poll_at=excluded.last_poll_at
    where worker.last_poll_at<=observed_at-interval '30 seconds';
  if not found then return jsonb_build_object('coveredUntil',deadline,'job',null); end if;

  if exists(select from erp_comm_cost.manual_deployment d join erp_comm_cost.manual_authorization a on a.id=d.authorization_id
    where d.deployment_id=p_deployment and 'media_upload'::erp_comm_cost.feature=any(a.features)) then
    perform erp_comm_cost.record_manual_usage('media_upload',p_deployment,'chat_stage_cleanup_poll');
  end if;

  select * into u from erp_private.chat_uploads z
    where manual_opened_by is not null and stage_permit is not null and state<>'attached'
      and cleanup_phase is distinct from 'cleaned' and cleanup_phase is distinct from 'attention'
      and coalesce(next_cleanup_at,stage_expires_at)<=observed_at and (write_lease_until is null or write_lease_until<=observed_at)
      and (cleanup_lease_until is null or cleanup_lease_until<=observed_at)
      and not exists(select from erp_private.chat_attachments where upload=z.id)
    order by coalesce(next_cleanup_at,stage_expires_at),id limit 1 for update skip locked;
  if u.id is not null then
    admission:=erp_comm_cost.cleanup('authorize_cleanup',jsonb_build_object('permitId',u.stage_permit,
      'endpoint','discard_partial_upload','resourceId','erp-chat-media/'||u.id,'attemptId',p_attempt));
    if admission->'ok' is distinct from 'true'::jsonb then
      update erp_private.chat_uploads set state='failed',cleanup_phase='attention',next_cleanup_at=null where id=u.id;
    elsif admission->'newAttempt'='true'::jsonb then
      update erp_private.chat_uploads set state='failed',cleanup_phase='leased',cleanup_attempt=p_attempt,
        manual_cleanup_claimed_by=p_deployment,cleanup_lease_until=deadline,next_cleanup_at=deadline where id=u.id;
      result:=jsonb_build_object('uploadId',u.id,'bucket','erp-chat-media','path',u.id::text,'attemptId',p_attempt,'leaseUntil',deadline);
    end if;
  end if;
  return jsonb_build_object('coveredUntil',deadline,'job',result);
end $$;

create function public.erp_chat_stage_manual_finish(p_deployment uuid,p_upload uuid,p_attempt uuid,p_absent boolean)
returns jsonb language plpgsql security definer set search_path='' set statement_timeout='5s' as $$
declare
  u erp_private.chat_uploads;
  ack jsonb;
begin
  if p_absent is null or erp_comm_cost.manual_deployment_known(p_deployment) is not true then
    raise sqlstate 'PT404' using message='Cleanup claim unavailable';
  end if;
  select * into u from erp_private.chat_uploads where id=p_upload and manual_opened_by is not null
    and cleanup_attempt=p_attempt and manual_cleanup_claimed_by=p_deployment for update;
  if u.id is null then raise sqlstate 'PT404' using message='Cleanup claim unavailable'; end if;
  if u.cleanup_phase='cleaned' then return jsonb_build_object('confirmed',true); end if;
  if u.cleanup_phase is distinct from 'leased' or u.state<>'failed'
    or u.cleanup_lease_until<=clock_timestamp() or exists(select from erp_private.chat_attachments where upload=u.id) then
    raise sqlstate 'PT404' using message='Cleanup claim unavailable';
  end if;
  if p_absent and not exists(select from storage.objects where bucket_id='erp-chat-media' and name=u.id::text) then
    ack:=erp_comm_cost.cleanup('confirm_cleanup',jsonb_build_object('permitId',u.stage_permit,
      'endpoint','discard_partial_upload','resourceId','erp-chat-media/'||u.id,'attemptId',p_attempt));
    if ack->'ok' is distinct from 'true'::jsonb then raise sqlstate 'PT503' using message='Cleanup confirmation unavailable'; end if;
    update erp_private.chat_uploads set cleanup_phase='cleaned',cleanup_lease_until=null,next_cleanup_at=null where id=u.id;
    return jsonb_build_object('confirmed',true);
  end if;
  update erp_private.chat_uploads set cleanup_phase='queued',cleanup_lease_until=null,
    next_cleanup_at=clock_timestamp()+interval '30 seconds' where id=u.id;
  return jsonb_build_object('confirmed',false);
end $$;

revoke all on function public.erp_chat_stage_manual_claim(uuid,uuid),public.erp_chat_stage_manual_finish(uuid,uuid,uuid,boolean)
  from public,anon,authenticated,service_role;
grant execute on function public.erp_chat_stage_manual_claim(uuid,uuid),public.erp_chat_stage_manual_finish(uuid,uuid,uuid,boolean)
  to service_role;
notify pgrst,'reload schema';
-- New installations must explicitly retain the existing denial of anonymous execution.
REVOKE EXECUTE ON FUNCTION public.erp_chat_stage_open(uuid,bigint,uuid,uuid) FROM PUBLIC, anon;
commit;
