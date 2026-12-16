begin;
set local lock_timeout='5s';

-- The continuous service shares the existing outbox. Its receipt state cannot
-- be replayed with a different deployment or with a lease from the pilot.
alter table erp_private.notification_push_jobs
  add column continuous_lease uuid,
  add column continuous_deployment uuid,
  add column continuous_stage text check(continuous_stage in ('claimed','prepared','confirmed')),
  add column continuous_deadline timestamptz;

create index notification_inbox_recent_unread on erp_private.notification_inbox(created_at,n) where read_at is null;
create index notification_chat_recent_messages on erp_private.chat_messages(sent_at,id) where deleted_at is null;

create function erp_private.notification_continuous_deadline(
  p_kind text,p_source uuid,p_created timestamptz
) returns timestamptz language sql stable set search_path='' as $$
  select case p_kind
    when 'chat' then (select m.sent_at from erp_private.chat_messages m where m.id=p_source)+interval '24 hours'
    when 'sos' then p_created+interval '5 minutes'
    when 'ptt' then p_created+interval '10 minutes'
    else p_created+interval '24 hours'
  end
$$;

create function erp_private.notification_continuous_sos(
  p_source uuid,p_sos boolean
) returns boolean language sql stable set search_path='' as $$
  select exists(
    select from erp_private.ptt_sos_events e where e.id=p_source
      and (e.is_cancellation or (p_sos is true and not exists(
        select from erp_private.ptt_sos_events cancel where cancel.incident_id=e.incident_id and cancel.is_cancellation)))
  )
$$;

create function erp_private.notification_continuous_project(p_calendar boolean) returns void
language plpgsql set search_path='' as $$
begin
  if not pg_try_advisory_xact_lock(hashtextextended('erp-notification-continuous-projection-v1',0)) then return;end if;
  if exists(select from erp_private.notification_capture_gate where enabled) then
    perform erp_private.notification_recover();
    if p_calendar is true then perform erp_private.notification_collect_due();end if;
  end if;

  -- Preserve the chat recipient predicates and consider only current messages
  -- so an old backlog cannot delay fresh push or replay onto a new handset.
  insert into erp_private.notification_inbox(kind,source,profile_id)
  select 'chat',m.id,member.profile_id
  from erp_private.chat_messages m join erp_private.chat_current_memberships member
    on member.conversation=m.conversation and member.left_at is null and member.joined_at<=m.sent_at and member.profile_id<>m.sender
  join erp_private.chat_conversations c on c.id=m.conversation
  where m.deleted_at is null and m.sent_at>statement_timestamp()-interval '24 hours'
    and erp_private.chat_active(member.profile_id)
    and exists(select from erp_private.comms_chat_gate where singleton and enabled)
    and (c.kind='group' or not erp_private.comms_pair_blocked(c.direct_low,c.direct_high))
    and not exists(select from erp_private.notification_inbox i where i.kind='chat' and i.source=m.id and i.profile_id=member.profile_id)
  order by m.sent_at,m.id,member.profile_id limit 100 on conflict(kind,source,profile_id) do nothing;

  insert into erp_private.notification_push_jobs(event,device,continuous_deadline)
  select i.id,d.id,job.deadline from erp_private.notification_inbox i
  cross join lateral (select erp_private.notification_continuous_deadline(i.kind,i.source,i.created_at) deadline) job
  join erp_private.notification_devices d on d.profile_id=i.profile_id
    and d.registered_at<=case when i.kind='chat' then job.deadline-interval '24 hours' else i.created_at end
  where i.kind in ('chat','erp','intake','timesheet','leaveStart','employeeExpiry','leaveChange')
    and i.created_at>statement_timestamp()-interval '24 hours' and i.read_at is null
    and job.deadline>statement_timestamp()+interval '25 seconds'
    and erp_comm_cost.notification_device_may_receive(d,i.kind)
    and not exists(select from erp_private.notification_push_jobs j where j.event=i.id and j.device=d.id)
  order by i.n,d.id limit 64 on conflict(event,device) do nothing;

  with expired as (
    select j.id from erp_private.notification_push_jobs j join erp_private.notification_inbox i on i.id=j.event
    where j.state in ('pending','working') and j.next_try<=statement_timestamp() and i.kind<>'budget'
      and (j.attempts>=case when i.kind='sos' then 3 else 8 end
        or coalesce(j.continuous_deadline,erp_private.notification_continuous_deadline(i.kind,i.source,i.created_at),'-infinity'::timestamptz)
           <=statement_timestamp()+interval '25 seconds')
    order by j.next_try,j.id limit 64 for update of j skip locked
  )
  update erp_private.notification_push_jobs j set state='failed',lease=null,prepared_permit=null,
    continuous_lease=null,continuous_deployment=null,continuous_stage=null
  from expired where j.id=expired.id;
end $$;

create function public.erp_notification_continuous_worker(p_op text,p_args jsonb) returns jsonb
language plpgsql security definer set search_path='' set lock_timeout='250ms' set statement_timeout='5s' as $$
declare
  deployment uuid:=(p_args->>'deploymentId')::uuid;
  j erp_private.notification_push_jobs;
  d erp_private.notification_devices;
  i erp_private.notification_inbox;
  target jsonb;
  prefs jsonb;
  actor uuid;
  claims text:=current_setting('request.jwt.claims',true);
  outcome text:=p_args->>'outcome';
  category text;
  deadline timestamptz;
  push_open boolean;
  sos_open boolean;
begin
  if jsonb_typeof(p_args) is distinct from 'object' or deployment is null
    or p_op is null or p_op not in ('status','project','claim','prepare','confirm','finish') then raise invalid_parameter_value;end if;
  if p_op<>'finish' then
    push_open:=erp_comm_cost.manual_authorization_current('push',deployment);
    if push_open is not true then return null;end if;
  end if;
  if p_op='status' then return 'true';end if;
  if p_op='project' then
    perform erp_private.notification_continuous_project((p_args->>'calendar')::boolean);
    return 'true';
  end if;
  if p_op in ('claim','prepare','confirm') then
    sos_open:=case when (p_args->>'sos')::boolean is true
      then erp_comm_cost.manual_authorization_current('sos',deployment) else false end;
  end if;

  if p_op='claim' then
    select jobs.* into j from erp_private.notification_push_jobs jobs join erp_private.notification_inbox e on e.id=jobs.event
    where jobs.state in ('pending','working') and jobs.next_try<=clock_timestamp() and e.kind<>'budget'
      and jobs.attempts<case when e.kind='sos' then 3 else 8 end
      and coalesce(jobs.continuous_deadline,erp_private.notification_continuous_deadline(e.kind,e.source,e.created_at))>clock_timestamp()+interval '25 seconds'
      and (e.kind<>'sos' or erp_private.notification_continuous_sos(e.source,sos_open))
    order by (e.kind='sos') desc,jobs.next_try,jobs.id limit 1 for update of jobs skip locked;
    if not found then return null;end if;
    select * into strict i from erp_private.notification_inbox where id=j.event;
    select * into strict d from erp_private.notification_devices where id=j.device;
    deadline:=coalesce(j.continuous_deadline,erp_private.notification_continuous_deadline(i.kind,i.source,i.created_at));
    j.lease:=gen_random_uuid();
    update erp_private.notification_push_jobs set state='working',lease=j.lease,prepared_permit=null,
      attempts=attempts+1,next_try=clock_timestamp()+interval '110 seconds',
      continuous_deployment=deployment,continuous_lease=j.lease,continuous_stage='claimed',continuous_deadline=deadline where id=j.id;
    return jsonb_build_object('jobId',j.id,'lease',j.lease,'profileId',d.profile_id::text,'sessionId',d.session_id,
      'control',i.kind='sos','deadlineMs',floor(extract(epoch from deadline)*1000)::bigint);
  end if;

  select * into j from erp_private.notification_push_jobs
  where id=(p_args->>'jobId')::uuid and state='working' and lease=(p_args->>'lease')::uuid
    and continuous_lease=lease and continuous_deployment=deployment and next_try>clock_timestamp()
  for update;
  if not found then return null;end if;
  select * into strict i from erp_private.notification_inbox where id=j.event;
  if p_op='finish' then
    if outcome is null or outcome not in ('accepted','retry','held','suppressed','failed','invalidToken') then raise invalid_parameter_value;end if;
    if outcome in ('accepted','invalidToken') and j.continuous_stage is distinct from 'confirmed' then return null;end if;

    if j.continuous_stage='confirmed' then
      perform erp_comm_cost.record_manual_usage('push',deployment,case
        when outcome='accepted' then 'notification_delivery_accepted' else 'notification_delivery_failed' end,1);
    end if;
    if outcome='invalidToken' then
      delete from erp_private.notification_devices where id=j.device;
      return 'true';
    end if;
    deadline:=clock_timestamp()+case when outcome='held' then interval '1 minute'
      else make_interval(secs=>least(1800,60*(2^least(j.attempts-1,7))::int)) end;
    update erp_private.notification_push_jobs set
      state=case when outcome in ('held','retry') and j.attempts<case when i.kind='sos' then 3 else 8 end
           and deadline+interval '25 seconds'<j.continuous_deadline then 'pending'
        when outcome in ('held','retry') then 'failed' else outcome end,
      lease=null,prepared_permit=null,next_try=deadline,
      continuous_lease=null,continuous_deployment=null,continuous_stage=null where id=j.id;
    return 'true';
  end if;

  if (p_op='prepare' and j.continuous_stage is distinct from 'claimed')
    or (p_op='confirm' and j.continuous_stage is distinct from 'prepared')
    or (i.kind='sos' and not erp_private.notification_continuous_sos(i.source,sos_open))
    or j.continuous_deadline <= clock_timestamp()+interval '10 seconds' then return null;end if;

  select * into d from erp_private.notification_devices where id=j.device and profile_id=i.profile_id;
  if not found or not erp_comm_cost.notification_device_may_receive(d,i.kind) then return null;end if;
  select auth_user_id into actor from public.user_profiles where id=d.profile_id and status='active' and must_change_password is false;
  if actor is null or erp_private.provider_actor_session_valid(d.profile_id,d.session_id) is not true then return null;end if;
  if i.kind in ('ptt','sos') and not exists(select from erp_private.ptt_phones ph where ph.profile_id=d.profile_id
    and ph.device_id=d.installation and ph.auth_session=d.session_id and ph.availability<>'offDuty' and not ph.stopped) then return null;end if;

  -- Run the existing ERP target policy under the registration's verified
  -- recipient/session context. The worker request carries no recipient identity.
  perform set_config('request.jwt.claims',jsonb_build_object('sub',actor,'session_id',d.session_id,'role','authenticated')::text,true);
  target:=erp_private.notification_target(i);
  perform set_config('request.jwt.claims',coalesce(claims,''),true);
  category:=case when target->>'category' in ('employeeExpiry','leaveChange') then 'erp' else target->>'category' end;
  select settings into prefs from erp_private.notification_preferences where profile_id=d.profile_id;
  if target is null or coalesce((target->>'read')::boolean,false) or not coalesce((target->>'pushEligible')::boolean,true)
    or not coalesce((prefs->>category)::boolean,true) then return null;end if;
  if p_op='prepare' then
    update erp_private.notification_push_jobs set continuous_stage='prepared' where id=j.id;
    return 'true';
  end if;

  update erp_private.notification_push_jobs set continuous_stage='confirmed' where id=j.id;
  perform erp_comm_cost.record_manual_usage('push',deployment,'notification_delivery_attempt',1);
  return jsonb_strip_nulls(jsonb_build_object('token',d.token,'eventId',i.id,'accountId',actor,'category',category,
    'label',case when i.kind='chat' and coalesce((prefs->>'label')::boolean,true) then left(regexp_replace(target->>'label','[[:cntrl:]]','','g'),100) end,
    'vibrate',coalesce((prefs->>'vibrate')::boolean,true),'sound',coalesce((prefs->>'sound')::boolean,true)));
end $$;

-- The old reader spends a finite alert/read credit. Current production control
-- discovery uses the same recipient/phone/target policy and keeps paid-pilot
-- alert history visible only to its original recipients.
create function public.erp_notification_continuous_control_read(
  p_kind text,p_event uuid,p_cursor bigint,p_profile bigint,p_session uuid,p_deployment uuid,p_native boolean
) returns jsonb language plpgsql security definer set search_path='' set lock_timeout='250ms' set statement_timeout='5s' as $$
declare i erp_private.notification_inbox;actor uuid;claims text:=current_setting('request.jwt.claims',true);
  target jsonb;rows jsonb:='[]';last_n bigint;answer jsonb;
begin
  if p_kind is null or p_kind not in ('list','resolve','markRead')
    or erp_comm_cost.manual_deployment_known(p_deployment) is not true
    or erp_private.provider_actor_session_valid(p_profile,p_session) is not true then raise insufficient_privilege;end if;
  select auth_user_id into strict actor from public.user_profiles where id=p_profile and status='active' and must_change_password is false;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',actor,'session_id',p_session,'role','authenticated')::text,true);
  if erp_private.comms_actor_id() is distinct from p_profile then raise insufficient_privilege;end if;
  if p_kind='list' then
    if p_event is not null then raise invalid_parameter_value;end if;
    for i in select * from erp_private.notification_inbox where profile_id=p_profile
      and (kind='budget' or (p_native is true and kind='sos')) and n<coalesce(p_cursor,9223372036854775807)
      order by n desc limit 16 loop
      last_n:=i.n;
      target:=erp_private.notification_target(i);
      if target is not null then rows:=rows||jsonb_build_array(target);end if;
    end loop;
    answer:=jsonb_build_object('items',rows,'nextCursor',case when exists(select from erp_private.notification_inbox x
      where x.profile_id=p_profile and (x.kind='budget' or (p_native is true and x.kind='sos')) and x.n<last_n) then last_n::text end);
  else
    select * into i from erp_private.notification_inbox where id=p_event and profile_id=p_profile
      and (kind='budget' or (p_native is true and kind='sos'));
    if not found then raise no_data_found;end if;
    answer:=erp_private.notification_target(i);
    if answer is null then raise no_data_found;end if;
    if p_kind='markRead' then
      update erp_private.notification_inbox set read_at=coalesce(read_at,clock_timestamp()) where id=i.id;
      answer:=jsonb_build_object('read',true);
    end if;
  end if;
  perform set_config('request.jwt.claims',coalesce(claims,''),true);
  return answer;
end $$;

-- A handset can revoke its own current binding while either chats or push is
-- paused. It cannot revoke another session's binding or replay an old delete.
create function public.erp_notification_continuous_unregister(
  p_args jsonb,p_profile bigint,p_session uuid,p_deployment uuid
) returns jsonb language plpgsql security definer set search_path=''
set lock_timeout='250ms' set statement_timeout='5s' as $$
declare
  target_installation uuid:=(p_args->>'installation')::uuid;
  target_mutation uuid:=(p_args->>'clientMutationId')::uuid;
  fingerprint bytea:=sha256(convert_to(jsonb_build_object('op','notifications.unregisterDevice','args',p_args)::text,'UTF8'));
begin
  if jsonb_typeof(p_args) is distinct from 'object' or p_args-array['installation','clientMutationId']<>'{}'
     or target_installation is null or target_mutation is null then raise invalid_parameter_value;end if;
  if erp_comm_cost.manual_deployment_known(p_deployment) is not true
     or erp_private.provider_actor_session_valid(p_profile,p_session) is not true then raise insufficient_privilege;end if;
  insert into erp_private.notification_setting_receipts values(p_profile,p_session,target_mutation,fingerprint) on conflict do nothing;
  if not found then
    if not exists(select from erp_private.notification_setting_receipts r
      where r.profile_id=p_profile and r.session_id=p_session and r.mutation=target_mutation and r.request_hash=fingerprint)
      then raise sqlstate 'PT409' using message='Operation changed';end if;
    return '{"registered":false}';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_profile::text||':'||target_installation::text,2));
  delete from erp_private.notification_devices where profile_id=p_profile and session_id=p_session and installation=target_installation;
  return '{"registered":false}';
end $$;

revoke all on function erp_private.notification_continuous_deadline(text,uuid,timestamptz),
  erp_private.notification_continuous_sos(uuid,boolean),erp_private.notification_continuous_project(boolean),
  public.erp_notification_continuous_worker(text,jsonb),
  public.erp_notification_continuous_control_read(text,uuid,bigint,bigint,uuid,uuid,boolean),
  public.erp_notification_continuous_unregister(jsonb,bigint,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.erp_notification_continuous_worker(text,jsonb),
  public.erp_notification_continuous_control_read(text,uuid,bigint,bigint,uuid,uuid,boolean),
  public.erp_notification_continuous_unregister(jsonb,bigint,uuid,uuid) to service_role;
notify pgrst, 'reload schema';
commit;
