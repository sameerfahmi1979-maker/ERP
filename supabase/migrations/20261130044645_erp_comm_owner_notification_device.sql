-- Permit one enrolled Android owner's budget alerts without enabling ordinary push.
-- No provider, registration, monetary proof, capacity, or scheduler is enrolled here.
begin;
set local lock_timeout = '2s';

alter table erp_private.notification_devices
  add column owner_control_approval_id uuid references erp_comm_cost.approval(id);

create table erp_private.notification_owner_installation (
  approval_id uuid primary key references erp_comm_cost.approval(id),
  installation uuid not null
);
create table erp_private.notification_owner_attempt (
  approval_id uuid not null references erp_comm_cost.approval(id),
  ordinal smallint not null check(ordinal between 1 and 3),
  permit_id uuid not null unique references erp_comm_cost.reservation(permit_id),
  primary key(approval_id,ordinal)
);
alter table erp_private.notification_owner_installation enable row level security;
alter table erp_private.notification_owner_attempt enable row level security;
revoke all on erp_private.notification_owner_installation,erp_private.notification_owner_attempt from public,anon,authenticated,service_role;

create function erp_comm_cost.owner_notification_actor_matches(p_profile text, p_session uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(
    select from erp_comm_cost.authority authority
    join public.user_profiles profile on profile.auth_user_id=authority.owner_auth_id
    where authority.singleton and profile.id::text=p_profile and profile.status='active'
      and profile.must_change_password is false
      and erp_private.provider_actor_session_valid(profile.id,p_session) is true
  )
$$;

create function erp_comm_cost.owner_notification_approval(
  p_profile bigint, p_session uuid, p_approval uuid
) returns boolean language sql stable set search_path='' as $$
  select exists (
    select from erp_comm_cost.authority authority
    join public.user_profiles profile on profile.auth_user_id=authority.owner_auth_id
    join erp_comm_cost.approval approval on approval.owner_auth_id=authority.owner_auth_id
    join erp_comm_cost.baseline_approval_receipt receipt on receipt.approval_id=approval.id
    where authority.singleton and profile.id=p_profile and profile.status='active'
      and profile.must_change_password is false
      and erp_private.provider_actor_session_valid(profile.id,p_session) is true
      and approval.id=p_approval and approval.scope='communications' and approval.currency='USD'
      and 'push'::erp_comm_cost.feature=any(approval.features)
      and approval.revoked_at is null and approval.approved_at<=statement_timestamp()
      and approval.ends_at>statement_timestamp()
      and receipt.owner_auth_id=approval.owner_auth_id and receipt.approved_at=approval.approved_at
      and receipt.fingerprint=erp_comm_cost.baseline_approval_fingerprint(approval)
  )
$$;

create function erp_comm_cost.owner_notification_setup_proof(
  p_profile text, p_session uuid, p_deployment uuid, p_through timestamptz
) returns text language sql volatile set search_path='' as $$
  select proof.operation_id
  from erp_comm_cost.command_envelope envelope
  join erp_comm_cost.proof proof on proof.operation_id=envelope.template_id
  join erp_comm_cost.approval approval on approval.id=proof.approval_id
  join public.user_profiles profile on profile.auth_user_id=approval.owner_auth_id
  join erp_comm_cost.host_proof_link host on host.operation_id=proof.operation_id
  where p_deployment is not null and p_through>clock_timestamp()
    and envelope.scope='communications' and envelope.feature='push'
    and envelope.command_op='notifications.registerOwnerDevice' and envelope.enabled
    and proof.scope=envelope.scope and proof.feature=envelope.feature
    and profile.id::text=p_profile
    and erp_comm_cost.owner_notification_approval(profile.id,p_session,approval.id)
    and approval.ends_at>=p_through and proof.valid_until>=p_through and proof.operational_stop_by>=p_through
    and erp_comm_cost.host_operation_covered(proof.operation_id,approval.id,p_deployment,true)
    and erp_comm_cost.retention_covered(proof)
    and not exists(select from erp_comm_cost.pause pause where pause.scope='communications' and pause.feature='push')
    and not exists(select from erp_comm_cost.meter meter where meter.operation_id=proof.operation_id
      and (meter.complete is false or meter.observed_at>clock_timestamp()
        or meter.observed_at+proof.max_meter_age<=clock_timestamp()
        or meter.valid_until<=clock_timestamp() or meter.covered_until<p_through))
    and not exists(select from erp_comm_cost.command_envelope other where other.template_id=proof.operation_id
      and (other.scope,other.feature,other.command_op) is distinct from (envelope.scope,envelope.feature,envelope.command_op))
    and not exists(select from erp_comm_cost.standing_envelope other where other.template_id=proof.operation_id)
    and (
      select count(*)=2 and count(distinct (meter.dimension,capacity.unit))=2 from erp_comm_cost.meter meter
      join erp_comm_cost.capacity capacity on capacity.id=meter.capacity_id
      where meter.operation_id=proof.operation_id and meter.upper_units=1
        and meter.dimension=capacity.dimension and capacity.enabled and capacity.valid_until>=p_through
        and capacity.valid_from<=clock_timestamp() and capacity.available_units between 1 and 3
        and (meter.dimension,capacity.unit) in (('database','owner_device_enrollment_slots'),('fcm','owner_device_token_bindings'))
    )
    and exists (
      select from erp_comm_cost.control_pool pool
      join erp_comm_cost.reservation reservation on reservation.permit_id=pool.permit_id
      where pool.kind='budget_alert' and pool.subject=p_profile and pool.enabled
        and pool.valid_until>=p_through and pool.used<pool.max_actions
        and reservation.scope='communications' and reservation.feature='push'
        and reservation.approval_id=approval.id and reservation.reserved_micros>0
        and reservation.consumed_at is not null and reservation.settled_at is null
        and (select count(*) from erp_comm_cost.control_debit debit where debit.pool=pool.permit_id and debit.lane='push')<pool.max_actions/2
        and (select count(*) from erp_comm_cost.control_debit debit where debit.pool=pool.permit_id and debit.lane='read')<pool.max_actions-pool.max_actions/2
    )
$$;

create function public.erp_notification_owner_device_ready(p_profile text, p_session uuid, p_deployment uuid)
returns boolean language sql volatile security definer set search_path='' as $$
  select case when erp_comm_cost.owner_notification_actor_matches(p_profile,p_session) then exists (
    select from erp_comm_cost.proof proof
    where proof.operation_id=erp_comm_cost.owner_notification_setup_proof(
      p_profile,p_session,p_deployment,clock_timestamp()+interval '120 seconds')
    and (select count(*) from erp_private.notification_owner_attempt attempt where attempt.approval_id=proof.approval_id)<3
    and not exists (
      select from erp_comm_cost.meter meter
      join erp_comm_cost.capacity capacity on capacity.id=meter.capacity_id
      where meter.operation_id=proof.operation_id
        and (meter.dimension,capacity.unit) in (('database','owner_device_enrollment_slots'),('fcm','owner_device_token_bindings'))
        and (select coalesce(sum(hold.units),0) from erp_comm_cost.unit_hold hold where hold.capacity_id=capacity.id)+1>capacity.available_units
    )
  ) else false end
$$;

create function public.erp_notification_owner_device_reserve(
  p_profile text, p_session uuid, p_deployment uuid, p_request jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  through_at timestamptz;
  template_id text;
  setup_approval_id uuid;
  next_ordinal smallint;
  reservation jsonb;
  args jsonb:=p_request->'args';
  uuid_format constant text:='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
begin
  if jsonb_typeof(p_request) is distinct from 'object' or jsonb_typeof(args) is distinct from 'object'
    or p_request->>'op' is distinct from 'notifications.registerOwnerDevice'
    or (p_request-array['op','args'])<>'{}' or (args-array['installation','token','clientMutationId'])<>'{}'
    or coalesce(args->>'installation','') !~ uuid_format or coalesce(args->>'clientMutationId','') !~ uuid_format
    or jsonb_typeof(args->'token') is distinct from 'string'
    or length(args->>'token') not between 32 and 4096 or args->>'token' !~ '^[A-Za-z0-9_:.%-]+$'
  then raise invalid_parameter_value;end if;

  if not erp_comm_cost.owner_notification_actor_matches(p_profile,p_session)
  then return jsonb_build_object('ok',false,'reason','owner_device_setup_unavailable');end if;
  perform 1 from erp_comm_cost.authority where singleton for update;
  through_at:=clock_timestamp()+interval '120 seconds';
  template_id:=erp_comm_cost.owner_notification_setup_proof(p_profile,p_session,p_deployment,through_at);
  if template_id is null
  then return jsonb_build_object('ok',false,'reason','owner_device_setup_unavailable');end if;

  select proof.approval_id into strict setup_approval_id from erp_comm_cost.proof proof where proof.operation_id=template_id;
  select count(*)+1 into next_ordinal from erp_private.notification_owner_attempt attempt
  where attempt.approval_id=setup_approval_id;
  if next_ordinal>3 then return jsonb_build_object('ok',false,'reason','owner_device_setup_limit_reached');end if;

  reservation:=erp_comm_cost.command('reserve',jsonb_build_object(
    'scope','communications','feature','push','actorId',p_profile,'operationId',gen_random_uuid(),
    'upperBoundMicros','0','liabilityEndsAt',through_at,'hostDeploymentId',p_deployment,
    'binding',jsonb_build_object('actorSessionId',p_session,'command',p_request)));
  if reservation->'ok'='true'::jsonb then
    insert into erp_private.notification_owner_attempt(approval_id,ordinal,permit_id)
    values(setup_approval_id,next_ordinal,(reservation->>'permitId')::uuid);
  end if;
  return reservation;
end
$$;

create function erp_comm_cost.take_owner_notification_registration(
  p_permit uuid, p_profile bigint, p_session uuid, p_installation uuid
) returns uuid language plpgsql set search_path='' as $$
declare
  registration erp_comm_cost.reservation;
  template_id text;
begin
  -- The ordinary take_permit already authenticated this JWT and locked authority.
  select * into registration from erp_comm_cost.reservation reservation
  where reservation.permit_id=p_permit and reservation.consumed_xid=pg_current_xact_id();
  template_id:=erp_comm_cost.owner_notification_setup_proof(p_profile::text,p_session,
    registration.host_deployment_id,registration.liability_ends_at);
  if template_id is null or registration.approval_id is null or not exists (
    select from erp_private.notification_owner_attempt attempt
    where attempt.approval_id=registration.approval_id and attempt.permit_id=registration.permit_id
  ) or not exists (
    select from erp_comm_cost.proof proof
    join erp_comm_cost.host_proof_link source on source.operation_id=proof.operation_id
    join erp_comm_cost.host_proof_link snapshot on snapshot.operation_id=registration.operation_id
      and source.funding_permit=snapshot.funding_permit
    where proof.operation_id=template_id and proof.approval_id=registration.approval_id
  ) or (
    select count(*) from erp_comm_cost.unit_hold hold
    join erp_comm_cost.capacity capacity on capacity.id=hold.capacity_id
    join erp_comm_cost.meter meter on meter.operation_id=template_id and meter.capacity_id=capacity.id
    where hold.permit_id=p_permit and hold.units=meter.upper_units and hold.units=1
      and (capacity.dimension,capacity.unit) in (('database','owner_device_enrollment_slots'),('fcm','owner_device_token_bindings'))
  )<>2 then
    raise sqlstate 'PT503' using message='Owner device setup funding unavailable';
  end if;
  insert into erp_private.notification_owner_installation(approval_id,installation)
  values(registration.approval_id,p_installation) on conflict do nothing;
  if not exists (select from erp_private.notification_owner_installation bound
    where bound.approval_id=registration.approval_id and bound.installation=p_installation)
  then raise sqlstate 'PT409' using message='Owner installation changed';end if;
  return registration.approval_id;
end
$$;

create function erp_comm_cost.notification_device_may_receive(
  p_device erp_private.notification_devices, p_kind text
) returns boolean language sql stable set search_path='' as $$
  select p_device.owner_control_approval_id is null or (p_kind='budget' and
    erp_comm_cost.owner_notification_approval(p_device.profile_id,p_device.session_id,p_device.owner_control_approval_id))
$$;

-- The ledger, registration receipts, and device jobs remain the sole sources of
-- truth. Patch exact anchors so signatures, callers, owners and grants are kept.
do $owner_device$
declare
  operations text[][]:=array[
    array['public.erp_notification_center(jsonb,uuid)','item_limit int:=40;',
      'owner_registration uuid; item_limit int:=40;'],
    array['public.erp_notification_center(jsonb,uuid)','op=''notifications.registerDevice'' then ''push''',
      'op in (''notifications.registerDevice'',''notifications.registerOwnerDevice'') then ''push'''],
    array['public.erp_notification_center(jsonb,uuid)',' select settings into pref',
      ' if op=''notifications.registerOwnerDevice'' then owner_registration:=erp_comm_cost.take_owner_notification_registration(p_permit,actor,sid,(a->>''installation'')::uuid);end if; select settings into pref'],
    array['public.erp_notification_center(jsonb,uuid)','op in(''notifications.setPreferences'',''notifications.registerDevice'',''notifications.unregisterDevice'')',
      'op in(''notifications.setPreferences'',''notifications.registerDevice'',''notifications.registerOwnerDevice'',''notifications.unregisterDevice'')'],
    array['public.erp_notification_center(jsonb,uuid)','and (op=''notifications.unregisterDevice'' or d.token=a->>''token'')))',
      'and (op<>''notifications.registerOwnerDevice'' or d.owner_control_approval_id=owner_registration)
        and (op=''notifications.unregisterDevice'' or d.token=a->>''token'')))'],
    array['public.erp_notification_center(jsonb,uuid)','elsif op=''notifications.registerDevice'' then',
      'elsif op in (''notifications.registerDevice'',''notifications.registerOwnerDevice'') then'],
    array['public.erp_notification_center(jsonb,uuid)','  delete from erp_private.notification_devices where token=a->>''token''',
      '  if owner_registration is not null and exists(select from erp_private.notification_devices d
    where (d.token=a->>''token'' and (d.profile_id<>actor or d.owner_control_approval_id is null))
      or (d.profile_id=actor and d.installation=(a->>''installation'')::uuid and d.owner_control_approval_id is null))
  then raise sqlstate ''PT409'' using message=''Registration changed'';end if;
  delete from erp_private.notification_devices where token=a->>''token'''],
    array['public.erp_notification_center(jsonb,uuid)','insert into erp_private.notification_devices(installation,profile_id,session_id,token) values((a->>''installation'')::uuid,actor,sid,a->>''token'') on conflict do nothing;',
      'insert into erp_private.notification_devices(installation,profile_id,session_id,token,owner_control_approval_id)
  values((a->>''installation'')::uuid,actor,sid,a->>''token'',owner_registration) on conflict do nothing;
  update erp_private.notification_devices
    set owner_control_approval_id=owner_registration
    where installation=(a->>''installation'')::uuid and profile_id=actor and session_id=sid and token=a->>''token''
      and owner_control_approval_id is not null and owner_control_approval_id is distinct from owner_registration;'],
    array['erp_private.notification_enqueue(text,uuid,bigint,uuid[])','and (p_kind not in (''ptt'',''sos'') or exists(',
      'and erp_comm_cost.notification_device_may_receive(d,p_kind) and (p_kind not in (''ptt'',''sos'') or exists('],
    array['erp_private.notification_project_devices()','where i.kind in (',
      'where erp_comm_cost.notification_device_may_receive(d,i.kind) and i.kind in ('],
    array['erp_comm_cost.signed_notification_project_devices(boolean,boolean)','where i.kind in (',
      'where erp_comm_cost.notification_device_may_receive(d,i.kind) and i.kind in ('],
    array['public.erp_notification_worker(text,jsonb)',' select * into j from erp_private.notification_push_jobs where id=(p_args',
      ' if p_op in (''prepare'',''confirm'') and exists(select from erp_private.notification_push_jobs job
   join erp_private.notification_devices device on device.id=job.device
   where job.id=(p_args->>''jobId'')::uuid and device.owner_control_approval_id is not null) then
   perform 1 from erp_comm_cost.authority where singleton for update;
 end if;
 select * into j from erp_private.notification_push_jobs where id=(p_args'],
    array['public.erp_notification_worker(text,jsonb)','select auth_user_id into actor from public.user_profiles where id=d.profile_id',
      'if not erp_comm_cost.notification_device_may_receive(d,i.kind) then return null;end if;
 select auth_user_id into actor from public.user_profiles where id=d.profile_id']
  ];
  operation text[];
  previous text;
begin
  foreach operation slice 1 in array operations loop
    previous:=pg_get_functiondef(operation[1]::regprocedure);
    if (length(previous)-length(replace(previous,operation[2],'')))/length(operation[2])<>1 then
      raise exception 'Unexpected owner device migration source for %',operation[1];
    end if;
    execute replace(previous,operation[2],operation[3]);
  end loop;
end
$owner_device$;

revoke execute on function
  erp_comm_cost.owner_notification_actor_matches(text,uuid),
  erp_comm_cost.owner_notification_approval(bigint,uuid,uuid),
  erp_comm_cost.owner_notification_setup_proof(text,uuid,uuid,timestamptz),
  erp_comm_cost.take_owner_notification_registration(uuid,bigint,uuid,uuid),
  erp_comm_cost.notification_device_may_receive(erp_private.notification_devices,text),
  public.erp_notification_owner_device_ready(text,uuid,uuid),
  public.erp_notification_owner_device_reserve(text,uuid,uuid,jsonb)
from public,anon,authenticated,service_role;
grant execute on function public.erp_notification_owner_device_ready(text,uuid,uuid),
  public.erp_notification_owner_device_reserve(text,uuid,uuid,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
