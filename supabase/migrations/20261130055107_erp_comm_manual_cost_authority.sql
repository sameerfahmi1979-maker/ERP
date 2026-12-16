-- Manual communications cost monitoring. The schema migration makes no owner
-- decision, configures no host, and schedules no external or provider activity.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table erp_comm_cost.manual_authorization (
  id uuid primary key default gen_random_uuid(),
  owner_auth_id uuid not null references auth.users(id),
  railway_service_id uuid not null,
  railway_environment_id uuid not null,
  features erp_comm_cost.feature[] not null check (cardinality(features) between 1 and 9
    and array_position(features,null) is null),
  authorized_at timestamptz not null default clock_timestamp() check (isfinite(authorized_at)),
  authorization_evidence text not null check (length(trim(authorization_evidence)) between 1 and 2048),
  revoked_at timestamptz check (isfinite(revoked_at) and revoked_at >= authorized_at)
);
create unique index manual_authorization_active on erp_comm_cost.manual_authorization ((true)) where revoked_at is null;

create table erp_comm_cost.manual_deployment (
  authorization_id uuid not null references erp_comm_cost.manual_authorization(id),
  deployment_id uuid not null,
  registered_at timestamptz not null default clock_timestamp(),
  primary key (authorization_id,deployment_id)
);
create index manual_deployment_lookup on erp_comm_cost.manual_deployment (deployment_id);

create table erp_comm_cost.manual_usage (
  utc_day date not null,
  feature erp_comm_cost.feature not null,
  operation text not null check (operation ~ '^[a-z][a-z0-9_.]{1,95}$'),
  deployment_id uuid not null,
  units bigint not null check (units > 0),
  primary key (utc_day,feature,operation,deployment_id)
);
alter table erp_comm_cost.manual_authorization enable row level security;
alter table erp_comm_cost.manual_deployment enable row level security;
alter table erp_comm_cost.manual_usage enable row level security;
revoke all on erp_comm_cost.manual_authorization,erp_comm_cost.manual_deployment,erp_comm_cost.manual_usage
  from public,anon,authenticated,service_role;

-- Existing feature consumers can keep their permit/operation foreign keys. This
-- lane stores technical deadlines and identity, with all financial values absent.
alter table erp_comm_cost.proof
  add column manual_authorization_id uuid references erp_comm_cost.manual_authorization(id),
  alter column max_meter_age drop not null,
  alter column shutdown_evidence drop not null,
  alter column headroom_micros drop not null,
  add constraint proof_cost_mode check (
    (manual_authorization_id is null and max_meter_age is not null
      and shutdown_evidence is not null and headroom_micros is not null)
    or (manual_authorization_id is not null and approval_id is null and max_meter_age is null
      and shutdown_evidence is null and retained_at_zero_cost_evidence is null and headroom_micros is null)
  );
alter table erp_comm_cost.reservation
  add column manual_authorization_id uuid,
  add column manual_command_op text,
  alter column floor_micros drop not null,
  alter column reserved_micros drop not null,
  add constraint reservation_manual_deployment foreign key (manual_authorization_id,host_deployment_id)
    references erp_comm_cost.manual_deployment (authorization_id,deployment_id),
  add constraint reservation_cost_mode check (
    (manual_authorization_id is null and manual_command_op is null
      and floor_micros is not null and reserved_micros is not null)
    or (manual_authorization_id is not null and manual_command_op is not null and approval_id is null
      and floor_micros is null and reserved_micros is null and settled_at is null
      and actor_session is not null and command_hash is not null and host_deployment_id is not null
      and isfinite(expires_at) and expires_at > issued_at)
  );
alter table erp_comm_cost.sos_limit
  alter column cancellation_evidence drop not null,
  alter column post_expiry_zero_cost_evidence drop not null,
  add constraint sos_evidence_pair check ((cancellation_evidence is null) = (post_expiry_zero_cost_evidence is null));

-- Executed only by the database release operator, using the existing verified ERP
-- owner binding and a reference to the owner's actual standing instruction.
create function erp_comm_cost.activate_manual_authorization(
  p_owner uuid,p_service uuid,p_environment uuid,p_features erp_comm_cost.feature[],p_evidence text
) returns uuid language plpgsql set search_path='' as $$
declare authorization_id uuid;
begin
  perform 1 from erp_comm_cost.authority where singleton for update;
  if not exists (
    select from erp_comm_cost.authority a join public.user_profiles p on p.auth_user_id=a.owner_auth_id
    where a.singleton and a.owner_auth_id=p_owner and p.status='active' and p.must_change_password is false
  ) then raise insufficient_privilege using message='Current verified communications owner required'; end if;
  if cardinality(p_features) is distinct from (select count(distinct f)::integer from unnest(p_features) f) then
    raise sqlstate '22023' using message='Distinct communications features required';
  end if;
  insert into erp_comm_cost.manual_authorization
    (owner_auth_id,railway_service_id,railway_environment_id,features,authorization_evidence)
  values (p_owner,p_service,p_environment,p_features,p_evidence) returning id into authorization_id;
  return authorization_id;
end $$;
create function erp_comm_cost.revoke_manual_authorization(p_authorization uuid)
returns boolean language plpgsql set search_path='' as $$
begin
  perform 1 from erp_comm_cost.authority where singleton for update;
  update erp_comm_cost.manual_authorization set revoked_at=clock_timestamp()
  where id=p_authorization and revoked_at is null;
  return found;
end $$;

create function erp_comm_cost.current_manual_authorization()
returns erp_comm_cost.manual_authorization language sql stable set search_path='' as $$
  select a from erp_comm_cost.manual_authorization a
  join erp_comm_cost.authority owner on owner.singleton and owner.owner_auth_id=a.owner_auth_id
  where a.revoked_at is null
    and exists(select from public.user_profiles p where p.auth_user_id=a.owner_auth_id
      and p.status='active' and p.must_change_password is false)
$$;
create function erp_comm_cost.manual_policy_control_enabled()
returns boolean language sql stable set search_path='' as $$
  select coalesce('chat'::erp_comm_cost.feature=any((erp_comm_cost.current_manual_authorization()).features),false)
$$;
create function erp_comm_cost.manual_feature_enabled(p_feature erp_comm_cost.feature)
returns boolean language sql stable set search_path='' as $$
  select coalesce(p_feature=any((erp_comm_cost.current_manual_authorization()).features),false)
    and not exists(select from erp_comm_cost.pause q where q.scope='communications' and q.feature=p_feature)
$$;
create function erp_comm_cost.manual_authorization_current(p_feature erp_comm_cost.feature,p_deployment uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(
    select from erp_comm_cost.current_manual_authorization() a
    join erp_comm_cost.manual_deployment d on d.authorization_id=a.id and d.deployment_id=p_deployment
    where p_feature=any(a.features)
      and not exists(select from erp_comm_cost.pause q where q.scope='communications' and q.feature=p_feature)
  )
$$;
create function erp_comm_cost.manual_deployment_known(p_deployment uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(select from erp_comm_cost.manual_deployment where deployment_id=p_deployment)
$$;
create function erp_comm_cost.manual_claim_deployment(p_service uuid,p_environment uuid,p_deployment uuid)
returns uuid language plpgsql set search_path='' as $$
declare authorized_id uuid;
begin
  if p_service is null or p_environment is null or p_deployment is null then return null; end if;
  perform 1 from erp_comm_cost.authority where singleton for update;
  select a.id into authorized_id from erp_comm_cost.current_manual_authorization() a
  where a.railway_service_id=p_service and a.railway_environment_id=p_environment;
  if not found then
    -- A disabled authorization grants only enrollment for cleanup workers on the
    -- same ERP host. Worker/feature SQL checks the exact prior obligation.
    select a.id into authorized_id from erp_comm_cost.manual_authorization a
    where a.railway_service_id=p_service and a.railway_environment_id=p_environment
      and a.revoked_at is not null
    order by a.revoked_at desc limit 1;
    if not found then return null; end if;
  end if;
  insert into erp_comm_cost.manual_deployment (authorization_id,deployment_id)
    values (authorized_id,p_deployment) on conflict (authorization_id,deployment_id) do nothing;
  return authorized_id;
end $$;
create function public.erp_comm_manual_deployment(p_service uuid,p_environment uuid,p_deployment uuid)
returns boolean language sql security definer set search_path='' as $$
  select erp_comm_cost.manual_claim_deployment(p_service,p_environment,p_deployment) is not null
$$;

create function erp_comm_cost.is_manual_permit(p_permit uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(select from erp_comm_cost.reservation where permit_id=p_permit and manual_authorization_id is not null)
$$;
create function erp_comm_cost.manual_permit_current(p_permit uuid)
returns boolean language sql volatile set search_path='' as $$
  select exists(
    select from erp_comm_cost.reservation r
    join erp_comm_cost.current_manual_authorization() a on a.id=r.manual_authorization_id
    join public.user_profiles p on p.id::text=r.actor_id
    where r.permit_id=p_permit and r.scope='communications' and r.expires_at>clock_timestamp()
      and r.settled_at is null and p.status='active' and p.must_change_password is false
      and erp_private.provider_actor_session_valid(p.id,r.actor_session)
      and erp_comm_cost.manual_authorization_current(r.feature,r.host_deployment_id)
  )
$$;
create function erp_comm_cost.record_manual_usage(
  p_feature erp_comm_cost.feature,p_deployment uuid,p_operation text,p_units bigint default 1
) returns void language plpgsql set search_path='' as $$
begin
  if not exists(
    select from erp_comm_cost.manual_deployment d
    join erp_comm_cost.manual_authorization a on a.id=d.authorization_id
    where d.deployment_id=p_deployment and p_feature=any(a.features)
  ) or p_units is null or p_units<=0 then
    raise sqlstate '22023' using message='Invalid communications usage observation';
  end if;
  insert into erp_comm_cost.manual_usage (utc_day,feature,operation,deployment_id,units)
    values ((clock_timestamp() at time zone 'UTC')::date,p_feature,p_operation,p_deployment,p_units)
  on conflict (utc_day,feature,operation,deployment_id)
    do update set units=erp_comm_cost.manual_usage.units+excluded.units;
end $$;

create function erp_comm_cost.manual_command_allowed(p_feature erp_comm_cost.feature,p_command text)
returns boolean language sql immutable set search_path='' as $$
  select coalesce(p_command=any(case p_feature
    when 'chat' then array[
      'chat.capabilities','chat.historyCapacity','chat.scopeReconcile','chat.resolveDmsReference','chat.directory',
      'chat.linkedIdentity','chat.avatarBinding','chat.conversations','chat.direct','chat.groupCreate','chat.groupChange',
      'chat.namedGrant','chat.conversation','chat.members','chat.messages','chat.refresh','chat.send','chat.edit',
      'chat.delete','chat.forward','chat.reaction','chat.pin','chat.star','chat.stars','chat.personal','chat.read',
      'chat.readers','chat.search','chat.media','chat.sync','notifications.list','notifications.webList',
      'notifications.resolve','notifications.webResolve','notifications.reply','notifications.markRead',
      'notifications.webMarkRead','notifications.preview','notifications.preferences','notifications.setPreferences',
      'notifications.unregisterDevice'
    ]
    when 'realtime' then array[
      'chat.pulse','chat.activity','ptt.channels','ptt.direct','ptt.creatorStatus','ptt.creatorGrant',
      'ptt.channelCreate','ptt.start','ptt.availability','ptt.pause','ptt.monitor','ptt.members',
      'ptt.request','ptt.manage','ptt.reopenReview','ptt.scopeReconcile','ptt.leave'
    ]
    when 'media_upload' then array['@transport','chat.uploadBegin','chat.uploadStatus','chat.uploadBind','chat.stageOpen','chat.uploadVerified']
    when 'media_download' then array['@transport','chat.attachmentBind']
    when 'export' then array['@transport','chat.exportPage']
    when 'push' then array['notifications.registerDevice']
    when 'ptt_live' then array['ptt.join','ptt.status','ptt.monitorLive','ptt.relay.press','ptt.relay.listen']
    when 'ptt_replay' then array[
      'pttRecording.preflight','pttRecording.prepare','pttRecording.bind','pttRecording.finalize',
      'pttRecording.read','pttRecording.authorize','pttRecording.liveAuthorize','pttRecording.receipt',
      'pttRecording.cacheCheck','pttRecording.history','pttRecording.recipients','pttRecording.fail'
    ]
    when 'sos' then array['sos.send','sos.history']
  end),false)
$$;

create function erp_comm_cost.reserve_manual(p_payload jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  f erp_comm_cost.feature := (p_payload->>'feature')::erp_comm_cost.feature;
  operation_key text := p_payload->>'operationId';
  actor text := p_payload->>'actorId';
  bound_command jsonb := p_payload#>'{binding,command}';
  command_op text := p_payload#>>'{binding,command,op}';
  bound_session uuid;
  bound_hash bytea;
  deployment uuid := (p_payload->>'hostDeploymentId')::uuid;
  authorization_id uuid;
  liability_ends timestamptz := (p_payload->>'liabilityEndsAt')::timestamptz;
  issued timestamptz;
  deadline timestamptz;
  r erp_comm_cost.reservation%rowtype;
  transport boolean := not (p_payload ? 'binding');
  spool jsonb := '{}'::jsonb;
begin
  if p_payload->>'scope' is distinct from 'communications' or f is null
    or length(trim(coalesce(operation_key,'')))=0 or length(operation_key)>256
    or actor is null or actor !~ '^[1-9][0-9]{0,18}$'
    or coalesce(p_payload->>'upperBoundMicros','') !~ '^(0|[1-9][0-9]{0,29})$'
    or not (p_payload ? 'liabilityEndsAt') then raise sqlstate '22023'; end if;

  if transport then
    bound_session := (p_payload->>'transportActorSessionId')::uuid;
    bound_command := '{"op":"@transport"}'::jsonb;
    command_op := '@transport';
  else
    bound_session := (p_payload#>>'{binding,actorSessionId}')::uuid;
    if command_op='@transport' or jsonb_typeof(bound_command) is distinct from 'object'
      or octet_length(bound_command::text)>524288 then raise sqlstate '22023'; end if;
  end if;
  if not erp_comm_cost.manual_command_allowed(f,command_op) then
    return jsonb_build_object('ok',false,'reason','command_profile_unavailable');
  end if;
  if not exists(select from public.user_profiles p where p.id::text=actor
    and p.status='active' and p.must_change_password is false
    and erp_private.provider_actor_session_valid(p.id,bound_session)) then
    return jsonb_build_object('ok',false,'reason','actor_session_unavailable');
  end if;
  authorization_id := erp_comm_cost.manual_claim_deployment(
    (p_payload->>'hostServiceId')::uuid,(p_payload->>'hostEnvironmentId')::uuid,deployment);
  if exists(select from erp_comm_cost.pause q where q.scope='communications' and q.feature=f) then
    return jsonb_build_object('ok',false,'reason','feature_paused');
  end if;
  if authorization_id is null or authorization_id is distinct from (erp_comm_cost.current_manual_authorization()).id
    or not erp_comm_cost.manual_authorization_current(f,deployment) then
    return jsonb_build_object('ok',false,'reason','manual_authorization_unavailable');
  end if;

  issued := clock_timestamp();
  if liability_ends is not null and (not isfinite(liability_ends) or liability_ends<=issued) then
    return jsonb_build_object('ok',false,'reason','liability_expired');
  end if;
  if command_op in ('sos.send','ptt.relay.press','ptt.relay.listen','chat.stageOpen','pttRecording.bind')
    and liability_ends is not null then
    return jsonb_build_object('ok',false,'reason','operation_conflict');
  end if;
  deadline := least(liability_ends,issued + case
    when transport or command_op in ('chat.stageOpen','pttRecording.bind','pttRecording.preflight') then interval '120 seconds'
    when command_op in ('ptt.join','ptt.monitorLive','ptt.relay.press','ptt.relay.listen') then interval '70 seconds'
    else interval '30 seconds'
  end);
  bound_hash := sha256(convert_to(bound_command::text,'UTF8'));
  if f='export' then
    spool := jsonb_build_object('spool',jsonb_build_object('bytesPerSlot','4294967296',
      'slotsPerVolume',2,'maxVolumes',1,'cleanupTailSeconds',720));
  end if;

  select * into r from erp_comm_cost.reservation existing where existing.operation_id=operation_key;
  if found then
    if r.manual_authorization_id is distinct from authorization_id or r.host_deployment_id is distinct from deployment
      or r.actor_id<>actor or r.feature<>f or r.actor_session is distinct from bound_session
      or r.command_hash is distinct from bound_hash or r.liability_ends_at is distinct from liability_ends
      or r.expires_at<=issued or (not transport and r.consumed_at is not null) then
      return jsonb_build_object('ok',false,'reason','operation_closed_or_changed');
    end if;
    return jsonb_build_object('ok',true,'permitId',r.permit_id,'expiresAt',r.expires_at,'newReservation',false)||spool;
  end if;
  if exists(select from erp_comm_cost.proof p where p.operation_id=operation_key) then
    return jsonb_build_object('ok',false,'reason','operation_conflict');
  end if;

  insert into erp_comm_cost.proof (operation_id,scope,actor_id,feature,liability_ends_at,
    operational_stop_by,valid_until,manual_authorization_id)
  values (operation_key,'communications',actor,f,liability_ends,deadline,deadline,authorization_id);
  insert into erp_comm_cost.reservation (operation_id,permit_id,scope,actor_id,feature,liability_ends_at,
    issued_at,expires_at,actor_session,command_hash,host_deployment_id,manual_authorization_id,manual_command_op,
    consumed_at,consumed_xid)
  values (operation_key,gen_random_uuid(),'communications',actor,f,liability_ends,issued,deadline,bound_session,
    bound_hash,deployment,authorization_id,command_op,case when transport then issued end,
    case when transport then pg_current_xact_id() end)
  returning * into r;
  if command_op in ('chat.stageOpen','pttRecording.preflight','pttRecording.bind') then
    insert into erp_comm_cost.cleanup_limit (operation_id,endpoint,max_resources,max_attempts)
    values (operation_key,'discard_partial_upload',1,3);
  end if;
  if command_op='sos.send' then
    insert into erp_comm_cost.sos_limit (operation_id,max_recipients,max_devices,max_push_attempts,max_control_reads,max_discovery_slots)
    values (operation_key,250,250,3,16,128);
  end if;
  perform erp_comm_cost.record_manual_usage(f,deployment,'permit_issued');
  if transport then perform erp_comm_cost.record_manual_usage(f,deployment,'permit_consumed'); end if;
  return jsonb_build_object('ok',true,'permitId',r.permit_id,'expiresAt',r.expires_at,'newReservation',true)||spool;
end $$;

create function erp_comm_cost.manual_effect_is_bound(p_permit uuid,p_command jsonb)
returns boolean language sql volatile set search_path='' as $$
  select erp_comm_cost.manual_permit_current(p_permit) and exists(
    select from erp_comm_cost.reservation r join public.user_profiles p on p.id::text=r.actor_id
    where r.permit_id=p_permit and r.consumed_xid=pg_current_xact_id_if_assigned()
      and r.actor_session::text=auth.jwt()->>'session_id' and p.auth_user_id=auth.uid()
      and r.manual_command_op=p_command->>'op'
      and r.command_hash=sha256(convert_to(p_command::text,'UTF8'))
  )
$$;
create function erp_comm_cost.manual_effect_limit(p_permit uuid,p_command jsonb,p_effect text)
returns bigint language plpgsql set search_path='' as $$
declare op text := p_command->>'op'; ceiling bigint;
begin
  if not erp_comm_cost.manual_effect_is_bound(p_permit,p_command) then
    raise sqlstate 'PT503' using message='effect_capacity_unavailable';
  end if;
  ceiling := case
    when op='chat.direct' and p_effect='chat_direct_members' then 2
    when op='chat.groupCreate' and p_effect='chat_group_members' then 4097
    when op='chat.groupChange' and p_effect='chat_group_members' then 1
    when op in ('chat.direct','chat.groupCreate','chat.groupChange') and p_effect='chat_scope_facts' then 32768
    when op in ('chat.send','chat.forward') and p_effect='chat_attachments' then 4096
    when op='chat.send' and p_effect='chat_mentions' then 4096
    when op='chat.edit' and p_effect='chat_mentions' then 8192
    when op='chat.historyCapacity' and p_effect='scope_history_slots' then 4096
    when op='chat.scopeReconcile' and p_effect='scope_departure' then 1
    when op in ('chat.scopeReconcile','ptt.scopeReconcile') and p_effect='scope_reconcile_work' then 250000
    when op in ('ptt.direct','ptt.channelCreate','ptt.manage') and p_effect='ptt_scope_facts' then 32768
    when op='ptt.monitorLive' and p_effect='ptt_monitor_rows' then 250
    when op in ('ptt.members','ptt.manage','ptt.reopenReview') and p_effect='ptt_roster_rows' then 4096
  end;
  if ceiling is null then raise sqlstate 'PT503' using message='effect_capacity_unavailable'; end if;
  return ceiling;
end $$;

create function erp_comm_cost.manual_usage_status()
returns jsonb language sql stable set search_path='' as $$
  with window_start as (select (clock_timestamp() at time zone 'UTC')::date - 6 as day),
  totals as (
    select m.feature,m.operation,sum(m.units)::text units
    from erp_comm_cost.manual_usage m cross join window_start w where m.utc_day>=w.day
    group by m.feature,m.operation
  )
  select jsonb_build_object('since',(w.day::timestamp at time zone 'UTC'),'byFeature',
    coalesce((select jsonb_agg(to_jsonb(t) order by t.feature,t.operation) from totals t),'[]'::jsonb))
  from window_start w
$$;

-- Keep the installed pilot implementations in place. Each source edit checks the
-- exact predecessor anchor and preserves the original function identity and ACL.
do $manual_entry_points$
declare
  patch record;
  definition text;
begin
  for patch in select * from (values
    ('erp_comm_cost.command(text,jsonb)',
      $old$if p_command in ('bind_cleanup','authorize_cleanup','confirm_cleanup') then$old$,
      $new$if p_command='reserve' and p_payload ?| array['hostServiceId','hostEnvironmentId','transportActorSessionId'] then
    return erp_comm_cost.reserve_manual(p_payload);
  end if;
  if p_command in ('bind_cleanup','authorize_cleanup','confirm_cleanup') then$new$),
    ('erp_comm_cost.command(text,jsonb)',
      $old$select * into r from erp_comm_cost.reservation where operation_id=op;$old$,
      $new$select * into r from erp_comm_cost.reservation where operation_id=op;
  if r.manual_authorization_id is not null then
    return jsonb_build_object('ok',false,'reason','operation_closed_or_changed');
  end if;$new$),
    ('erp_comm_cost.take_service_permit(uuid,text,text,text,uuid,jsonb)',
      $old$select * into r from erp_comm_cost.reservation where permit_id=p_permit;$old$,
      $new$select * into r from erp_comm_cost.reservation where permit_id=p_permit;
  if r.manual_authorization_id is not null then
    if not erp_comm_cost.manual_permit_current(p_permit) or r.consumed_at is not null
      or r.manual_command_op='@transport' or r.scope is distinct from p_scope
      or r.feature::text is distinct from p_feature or r.actor_id is distinct from p_profile
      or r.actor_session is distinct from p_session
      or r.command_hash is distinct from sha256(convert_to(p_command::text,'UTF8')) then
      raise sqlstate 'PT503' using message='budget_permit_unavailable';
    end if;
    update erp_comm_cost.reservation set consumed_at=n, consumed_xid=pg_current_xact_id() where permit_id=p_permit;
    perform erp_comm_cost.record_manual_usage(r.feature,r.host_deployment_id,'permit_consumed');
    return;
  end if;$new$),
    ('erp_comm_cost.host_reservation_covered(erp_comm_cost.reservation)',
      $old$select erp_comm_cost.host_operation_covered(r.operation_id,r.approval_id,r.host_deployment_id,false)$old$,
      $new$select r.manual_authorization_id is null
   and erp_comm_cost.host_operation_covered(r.operation_id,r.approval_id,r.host_deployment_id,false)$new$),
    ('erp_comm_cost.permit_prepaid_current(uuid)',
      $old$if r.permit_id is null then return false; end if;$old$,
      $new$if r.permit_id is null or r.manual_authorization_id is not null then return false; end if;$new$),
    ('erp_comm_cost.permit_baseline_current(uuid)',
      $old$where r.permit_id=p_permit and case when$old$,
      $new$where r.permit_id=p_permit and r.manual_authorization_id is null and case when$new$),
    ('erp_comm_cost.effect_scan_limit(uuid,jsonb,text)',
      $old$declare ceiling numeric;
begin$old$,
      $new$declare ceiling numeric;
begin
  if erp_comm_cost.is_manual_permit(p_permit) then
    return erp_comm_cost.manual_effect_limit(p_permit,p_command,p_effect);
  end if;$new$),
    ('erp_comm_cost.ptt_receipt_scan_limit(uuid,jsonb)',
      $old$declare ceiling numeric;
begin$old$,
      $new$declare ceiling numeric;
begin
  if erp_comm_cost.is_manual_permit(p_permit) then
    if p_command->>'op' is distinct from 'ptt.relay.press'
      or not erp_comm_cost.manual_effect_is_bound(p_permit,p_command) then
      raise sqlstate 'PT503' using message='ptt_receipt_capacity_unavailable';
    end if;
    return 250;
  end if;$new$),
    ('erp_comm_cost.require_sos_envelope(uuid,integer,integer)',
      $old$r.consumed_xid=pg_current_xact_id() and erp_comm_cost.retention_covered(p);$old$,
      $new$r.consumed_xid=pg_current_xact_id() and case when r.manual_authorization_id is not null then
      sl.cancellation_evidence is null and r.manual_command_op='sos.send' and erp_comm_cost.manual_permit_current(p_permit)
    else erp_comm_cost.retention_covered(p) end;$new$),
    ('erp_comm_cost.operator(text,uuid,text,jsonb)',
      $old$    select * into a from erp_comm_cost.approval x where x.scope=sc and x.owner_auth_id=owner_id and x.revoked_at is null$old$,
      $new$    if (erp_comm_cost.current_manual_authorization()).id is not null then
      select coalesce(jsonb_object_agg(q.feature,q.reason),'{}'::jsonb) into pauses from erp_comm_cost.pause q where q.scope=sc;
      return jsonb_build_object('scope',sc,'canApprove',false,'canMonitor',allowed,'ownerBound',true,
        'approval',null,'paused',pauses,'heldReasons','[]'::jsonb,'costMode','manual',
        'manualUsage',erp_comm_cost.manual_usage_status());
    end if;
    select * into a from erp_comm_cost.approval x where x.scope=sc and x.owner_auth_id=owner_id and x.revoked_at is null$new$),
    ('erp_comm_cost.operator(text,uuid,text,jsonb)',
      $old$if p_op='budget.approve' then
    if (p_args->>'currency')$old$,
      $new$if p_op='budget.approve' then
    if (erp_comm_cost.current_manual_authorization()).id is not null then
      raise sqlstate 'PT409' using message='Manual communications authorization is active';
    end if;
    if (p_args->>'currency')$new$)
  ) p(signature,source,replacement)
  loop
    definition:=replace(pg_get_functiondef(patch.signature::regprocedure),E'\r\n',E'\n');
    if length(definition)-length(replace(definition,patch.source,''))<>length(patch.source) then
      raise exception 'Unexpected communications manual cost predecessor: % / %',patch.signature,patch.source;
    end if;
    execute replace(definition,patch.source,patch.replacement);
  end loop;
end $manual_entry_points$;

revoke all on function erp_comm_cost.activate_manual_authorization(uuid,uuid,uuid,erp_comm_cost.feature[],text),
  erp_comm_cost.revoke_manual_authorization(uuid),erp_comm_cost.current_manual_authorization(),
  erp_comm_cost.manual_policy_control_enabled(),erp_comm_cost.manual_feature_enabled(erp_comm_cost.feature),
  erp_comm_cost.manual_authorization_current(erp_comm_cost.feature,uuid),erp_comm_cost.manual_deployment_known(uuid),
  erp_comm_cost.manual_claim_deployment(uuid,uuid,uuid),erp_comm_cost.is_manual_permit(uuid),
  erp_comm_cost.manual_permit_current(uuid),erp_comm_cost.record_manual_usage(erp_comm_cost.feature,uuid,text,bigint),
  erp_comm_cost.manual_command_allowed(erp_comm_cost.feature,text),erp_comm_cost.reserve_manual(jsonb),
  erp_comm_cost.manual_effect_is_bound(uuid,jsonb),erp_comm_cost.manual_effect_limit(uuid,jsonb,text),
  erp_comm_cost.manual_usage_status(),public.erp_comm_manual_deployment(uuid,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.erp_comm_manual_deployment(uuid,uuid,uuid) to service_role;
commit;
