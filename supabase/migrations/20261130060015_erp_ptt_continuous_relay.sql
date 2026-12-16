-- Continuous Railway live audio and recording cleanup. No runtime or gate is opened by this migration.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';

create table erp_private.ptt_manual_relay_runtime (
 singleton boolean primary key default true check(singleton),
 deployment_id uuid not null,
 boot_id uuid not null,
 generation bigint not null check(generation>0),
 poll_id uuid not null,
 claim_until timestamptz not null,
 next_poll_at timestamptz not null,
 healthy_until timestamptz not null
);
alter table erp_private.ptt_manual_relay_runtime enable row level security;
revoke all on erp_private.ptt_manual_relay_runtime from public,anon,authenticated,service_role;

alter table erp_private.ptt_relay_grants alter column funding_permit drop not null,
 add column manual_deployment uuid,
 add column manual_boot uuid,
 add column manual_generation bigint,
 add constraint ptt_relay_grant_authority check (
  (funding_permit is not null and manual_deployment is null and manual_boot is null and manual_generation is null)
  or (funding_permit is null and manual_deployment is not null and manual_boot is not null and manual_generation>0 and manual_generation is not null)
 );
alter table erp_private.ptt_recording_uploads add column manual_cleanup_poll uuid;
create index ptt_manual_recording_cleanup_order
 on erp_private.ptt_recording_uploads(cleanup_after,id) include (expires_at,permit_id);
create unique index ptt_manual_recording_cleanup_poll
 on erp_private.ptt_recording_uploads(manual_cleanup_poll) where manual_cleanup_poll is not null;

create function erp_private.ptt_manual_relay_current(p_deployment uuid,p_boot uuid default null,p_generation bigint default null)
returns boolean language sql volatile set search_path='' as $$
 select p_deployment is not null and exists(
  select from erp_private.ptt_manual_relay_runtime w
  where w.deployment_id=p_deployment and (p_boot is null or w.boot_id=p_boot)
   and (p_generation is null or w.generation=p_generation) and w.healthy_until>clock_timestamp()
   and erp_comm_cost.manual_authorization_current('ptt_live',w.deployment_id)
   and erp_comm_cost.manual_authorization_current('ptt_replay',w.deployment_id)
   and exists(select from erp_private.ptt_feature_gate where feature='ptt_live' and enabled)
   and exists(select from erp_private.ptt_recording_gate where enabled))
$$;

create function erp_private.ptt_manual_relay_permit_current(p_grant erp_private.ptt_relay_grants)
returns boolean language sql volatile set search_path='' as $$
 select p_grant.manual_boot is not null and p_grant.manual_generation is not null
  and p_grant.attempt_limit=480 and erp_private.ptt_manual_relay_current(
   p_grant.manual_deployment,p_grant.manual_boot,p_grant.manual_generation)
  and erp_comm_cost.manual_permit_current(p_grant.permit_id)
  and exists(select from erp_comm_cost.reservation r where r.permit_id=p_grant.permit_id
   and r.feature='ptt_live' and r.scope='communications' and r.host_deployment_id=p_grant.manual_deployment
   and r.actor_id=p_grant.profile_id::text and r.actor_session=p_grant.auth_session
   and r.liability_ends_at is null and r.consumed_at is not null and r.settled_at is null)
$$;

-- One process owns the relay and its recording cleanup. A claim is short and
-- a successor may recover a stage only after the active process's lease lapses.
create function public.erp_ptt_manual_recording_claim(p_deployment uuid,p_boot uuid,p_poll uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare w erp_private.ptt_manual_relay_runtime; stage erp_private.ptt_recording_uploads;
 n timestamptz; replaced boolean; ok jsonb;
begin
 if p_deployment is null or p_boot is null or p_poll is null
  or not erp_comm_cost.manual_deployment_known(p_deployment) then return null; end if;
 perform erp_private.ptt_lock();
 n:=clock_timestamp();
 select * into w from erp_private.ptt_manual_relay_runtime where singleton for update;
 if w.boot_id is null then
  if not erp_comm_cost.manual_authorization_current('ptt_live',p_deployment)
   or not erp_comm_cost.manual_authorization_current('ptt_replay',p_deployment)
   or not exists(select from erp_private.ptt_feature_gate where feature='ptt_live' and enabled)
   or not exists(select from erp_private.ptt_recording_gate where enabled)
   or exists(select from erp_private.ptt_relay_window where enabled)
   or exists(select from erp_private.ptt_endpoints where phase<>'closed')
   or exists(select from erp_private.ptt_leases where ended_at is null and expires_at>n)
   or exists(select from erp_private.ptt_recording_uploads) then return null; end if;
  insert into erp_private.ptt_manual_relay_runtime
   (deployment_id,boot_id,generation,poll_id,claim_until,next_poll_at,healthy_until)
   values(p_deployment,p_boot,1,p_poll,n+interval '12 seconds',n+interval '4 seconds','-infinity')
   returning * into w;
 else
  if w.claim_until>n or w.next_poll_at>n or w.poll_id=p_poll then return null; end if;
  if (not erp_comm_cost.manual_authorization_current('ptt_live',p_deployment)
      or not erp_comm_cost.manual_authorization_current('ptt_replay',p_deployment)
      or not exists(select from erp_private.ptt_feature_gate where feature='ptt_live' and enabled)
      or not exists(select from erp_private.ptt_recording_gate where enabled))
   and not exists(select from erp_private.ptt_recording_uploads u
      where u.expires_at<=n and u.cleanup_after<=n and erp_comm_cost.is_manual_permit(u.permit_id))
   then return null; end if;
  replaced:=w.healthy_until<=n or w.boot_id<>p_boot or w.deployment_id<>p_deployment;
  if replaced and w.healthy_until>n then return null; end if;
  if replaced then
   update erp_private.ptt_leases f set ended_at=least(n,f.expires_at),
    end_reason=case when f.expires_at<=n then 'expired' else 'revoked' end
   from erp_private.ptt_relay_grants g where f.id=g.lease_id and g.role='speaker'
   and g.manual_deployment=w.deployment_id and g.manual_boot=w.boot_id
   and g.manual_generation=w.generation and f.ended_at is null;
  end if;
  update erp_private.ptt_manual_relay_runtime set deployment_id=p_deployment,boot_id=p_boot,
   generation=case when replaced then w.generation+1 else w.generation end,
   poll_id=p_poll,claim_until=n+interval '12 seconds',next_poll_at=n+interval '4 seconds'
  where singleton returning * into w;
 end if;
 if erp_comm_cost.manual_authorization_current('ptt_replay',p_deployment) then
  perform erp_comm_cost.record_manual_usage('ptt_replay',p_deployment,'recording_cleanup_poll',1);
 end if;
 select u.* into stage from erp_private.ptt_recording_uploads u
 join erp_comm_cost.cleanup_resource b on b.permit_id=u.permit_id and b.resource_id=u.id::text
  and b.endpoint='discard_partial_upload' and b.closed_at is null and b.retained_at is null
 where u.cleanup_after<=n and u.expires_at<=n and erp_comm_cost.is_manual_permit(u.permit_id)
 and (select count(*) from erp_comm_cost.cleanup_attempt a
      where a.endpoint=b.endpoint and a.resource_id=b.resource_id)<b.max_attempts
 order by u.cleanup_after,u.id limit 1 for update of u;
 if stage.id is not null then
  update erp_private.ptt_recording_uploads
  set cleanup_after=n+interval '1 minute',cleanup_attempt=gen_random_uuid(),manual_cleanup_poll=p_poll
  where id=stage.id returning * into stage;
  ok:=erp_comm_cost.cleanup('authorize_cleanup',jsonb_build_object('permitId',stage.permit_id,
   'endpoint','discard_partial_upload','resourceId',stage.id,'attemptId',stage.cleanup_attempt));
  if (ok->>'ok')::boolean is not true or (ok->>'newAttempt')::boolean is not true then raise sqlstate 'PT503'; end if;
 end if;
 return jsonb_build_object('leaseUntil',w.claim_until,'job',case when stage.id is not null
  then jsonb_build_object('objectId',stage.id,'attemptId',stage.cleanup_attempt) end);
end $$;

create function public.erp_ptt_manual_recording_finish(p_deployment uuid,p_boot uuid,p_poll uuid,
 p_object uuid,p_attempt uuid,p_healthy boolean)
returns boolean language plpgsql security definer set search_path='' as $$
declare w erp_private.ptt_manual_relay_runtime; stage erp_private.ptt_recording_uploads; ok jsonb; n timestamptz;
begin
 if p_healthy is null or not erp_comm_cost.manual_deployment_known(p_deployment) then return false; end if;
 perform erp_private.ptt_lock();
 n:=clock_timestamp();
 select * into w from erp_private.ptt_manual_relay_runtime where singleton and deployment_id=p_deployment
  and boot_id=p_boot and poll_id=p_poll and claim_until>n for update;
 if not found then return false; end if;
 select * into stage from erp_private.ptt_recording_uploads u where u.manual_cleanup_poll=p_poll for update;
 if stage.id is not null then
  if p_object is distinct from stage.id or p_attempt is distinct from stage.cleanup_attempt
   or stage.expires_at>n or not erp_comm_cost.is_manual_permit(stage.permit_id) then return false; end if;
  if p_healthy then
   if exists(select from storage.objects where bucket_id='erp-ptt-recordings' and name=stage.id::text||'.wav') then return false; end if;
   ok:=erp_comm_cost.cleanup('confirm_cleanup',jsonb_build_object('permitId',stage.permit_id,
    'endpoint','discard_partial_upload','resourceId',stage.id,'attemptId',p_attempt));
   if (ok->>'ok')::boolean is not true then return false; end if;
   delete from erp_private.ptt_recording_uploads where id=stage.id;
  end if;
 elsif p_object is not null or p_attempt is not null then return false;
 end if;
 update erp_private.ptt_manual_relay_runtime set claim_until=n,
  healthy_until=case when p_healthy then n+interval '20 seconds' else n end where singleton;
 return true;
end $$;

do $manual_relay$
declare item record; source text; matches integer; definitions jsonb:='{}';
begin
 for item in select * from (values
  ('erp_private.ptt_relay_window_active(interval)',
   $old$where m.enabled and h.admission_ends_at$old$,
   $new$where m.enabled and not exists(select from erp_private.ptt_manual_relay_runtime) and h.admission_ends_at$new$),
  ('public.erp_ptt_relay_capability_v1(uuid,uuid)',
   $old$if p_deployment is null or p_boot is null then return false; end if;$old$,
   $new$if p_deployment is null or p_boot is null then return false; end if;
 if exists(select from erp_private.ptt_manual_relay_runtime) then
  return erp_private.ptt_manual_relay_current(p_deployment,p_boot);
 end if;$new$),
  ('erp_private.ptt_relay_attempt_limit(uuid)',
   $old$select attempts::integer from bounds where attempts between 1 and 480
  and attempts=trunc(attempts) and bytes>=8000*attempts$old$,
   $new$select 480 where erp_comm_cost.is_manual_permit(p_permit) and erp_comm_cost.manual_permit_current(p_permit)
 union all select attempts::integer from bounds where attempts between 1 and 480
  and attempts=trunc(attempts) and bytes>=8000*attempts and not erp_comm_cost.is_manual_permit(p_permit)$new$),
  ('erp_private.ptt_relay_permit_current(erp_private.ptt_relay_grants,erp_comm_cost.host_window)',
   $old$select exists(select from erp_comm_cost.reservation r$old$,
   $new$select case when p_grant.manual_deployment is not null then erp_private.ptt_manual_relay_permit_current(p_grant)
 else exists(select from erp_comm_cost.reservation r$new$),
  ('erp_private.ptt_relay_permit_current(erp_private.ptt_relay_grants,erp_comm_cost.host_window)',
   $old$and erp_private.ptt_relay_attempt_limit(r.permit_id)=p_grant.attempt_limit)$old$,
   $new$and erp_private.ptt_relay_attempt_limit(r.permit_id)=p_grant.attempt_limit) end$new$),
  ('erp_private.ptt_relay_source_ready(uuid)',
   $old$select exists(select from erp_private.ptt_relay_window_active() h$old$,
   $new$select exists(select from erp_private.ptt_relay_grants g
 join erp_private.ptt_leases f on f.id=g.lease_id
 where g.manual_deployment is not null and f.id=p_lease and g.role='speaker' and g.published_at is not null
 and f.profile_id=g.profile_id and f.epoch=g.epoch
 and erp_private.ptt_relay_grant_current(g,f,null::erp_comm_cost.host_window)
 and erp_private.ptt_recording_ready(f.id,f.profile_id,f.epoch))
 or exists(select from erp_private.ptt_relay_window_active() h$new$),
  ('public.erp_ptt_relay_grant_v1(jsonb,uuid)',
   $old$episodes bigint[]; episode_limit bigint; attempts integer;$old$,
   $new$episodes bigint[]; episode_limit bigint; attempts integer; manual_generation bigint;
 manual boolean:=erp_comm_cost.is_manual_permit(p_permit);$new$),
  ('public.erp_ptt_relay_grant_v1(jsonb,uuid)',
   $old$select * into host from erp_private.ptt_relay_window_active();
 if not found or host.deployment_id<>deployment or not exists(select from erp_private.ptt_relay_window
   where funding_permit=host.funding_permit and boot_id=boot) then
  raise sqlstate 'PT503' using message='Relay transport unavailable';
 end if;$old$,
   $new$if manual then
  select w.generation into manual_generation from erp_private.ptt_manual_relay_runtime w
   where w.deployment_id=deployment and w.boot_id=boot and erp_private.ptt_manual_relay_current(deployment,boot);
  if manual_generation is null then raise sqlstate 'PT503' using message='Relay transport unavailable'; end if;
 else
  select * into host from erp_private.ptt_relay_window_active();
  if not found or exists(select from erp_private.ptt_manual_relay_runtime)
   or host.deployment_id<>deployment or not exists(select from erp_private.ptt_relay_window
    where funding_permit=host.funding_permit and boot_id=boot) then
   raise sqlstate 'PT503' using message='Relay transport unavailable';
  end if;
 end if;$new$),
  ('public.erp_ptt_relay_grant_v1(jsonb,uuid)',
   $old$select least(r.expires_at,p.valid_until,p.operational_stop_by,host.admission_ends_at) into limit_at$old$,
   $new$if manual then
  select r.expires_at into limit_at from erp_comm_cost.reservation r where r.permit_id=p_permit
   and r.host_deployment_id=deployment and r.liability_ends_at is null;
 else
  select least(r.expires_at,p.valid_until,p.operational_stop_by,host.admission_ends_at) into limit_at$new$),
  ('public.erp_ptt_relay_grant_v1(jsonb,uuid)',
   $old$and r.approval_id=host.approval_id and r.liability_ends_at is null and r.reserved_micros>0;$old$,
   $new$and r.approval_id=host.approval_id and r.liability_ends_at is null and r.reserved_micros>0;
 end if;$new$),
  ('public.erp_ptt_relay_grant_v1(jsonb,uuid)',
   $old$epoch,membership_episode,phone_generation,role,attempt_limit,expires_at)
  values(floor_row.id,host.funding_permit,p_permit,actor,login_session,
    phone_epoch,actor_episode,actor_generation,port_role,attempts,least(floor_row.expires_at,limit_at))$old$,
   $new$epoch,membership_episode,phone_generation,role,attempt_limit,expires_at,manual_deployment,manual_boot,manual_generation)
  values(floor_row.id,host.funding_permit,p_permit,actor,login_session,
    phone_epoch,actor_episode,actor_generation,port_role,attempts,least(floor_row.expires_at,limit_at),
    case when manual then deployment end,case when manual then boot end,manual_generation)$new$),
  ('public.erp_ptt_relay_grant_v1(jsonb,uuid)',
   $old$'admissionEndsAt',host.admission_ends_at$old$,
   $new$'admissionEndsAt',case when manual then grant_row.expires_at else host.admission_ends_at end$new$),
  ('public.erp_ptt_relay_check_v1(uuid,bigint,uuid,uuid,uuid)',
   $old$select * into h from erp_private.ptt_relay_window_active();$old$,
   $new$select * into g from erp_private.ptt_relay_grants where id=p_grant and profile_id=p_actor and auth_session=p_session;
 if not found then return false; end if;
 if g.manual_deployment is not null then
  if g.manual_deployment is distinct from p_deployment or g.manual_boot is distinct from p_boot then return false; end if;
 else
  select * into h from erp_private.ptt_relay_window_active();$new$),
  ('public.erp_ptt_relay_check_v1(uuid,bigint,uuid,uuid,uuid)',
   $old$select * into g from erp_private.ptt_relay_grants where id=p_grant and profile_id=p_actor and auth_session=p_session;
 if not found then return false; end if;
 select * into f$old$,
   $new$end if;
 select * into f$new$),
  ('public.erp_ptt_relay_authorize_frame_v1(uuid,uuid,uuid,uuid)',
   $old$declare actor bigint; login_session$old$,
   $new$declare actor bigint; manual boolean; login_session$new$),
  ('public.erp_ptt_relay_authorize_frame_v1(uuid,uuid,uuid,uuid)',
   $old$select g.profile_id into actor from erp_private.ptt_relay_grants g$old$,
   $new$select g.profile_id,g.manual_deployment is not null into actor,manual from erp_private.ptt_relay_grants g$new$),
  ('public.erp_ptt_relay_authorize_frame_v1(uuid,uuid,uuid,uuid)',
   $old$return public.erp_ptt_relay_check_v1(p_grant,actor,login_session,p_deployment,p_boot);$old$,
   $new$if not public.erp_ptt_relay_check_v1(p_grant,actor,login_session,p_deployment,p_boot) then return false; end if;
 if manual then
  begin
   perform erp_private.comms_require_terms();
  exception when insufficient_privilege then return false;
  end;
  perform erp_comm_cost.record_manual_usage('ptt_live',p_deployment,'relay_frame_authorized',1);
 end if;
 return true;$new$),
  ('public.erp_ptt_relay_seal_v1(uuid,bigint,uuid,uuid,uuid,integer,text)',
   $old$select * into h from erp_private.ptt_relay_window_active();
 if not found or h.deployment_id is distinct from p_deployment or not exists(select from erp_private.ptt_relay_window
   where funding_permit=h.funding_permit and boot_id=p_boot) then return false; end if;
 select * into g from erp_private.ptt_relay_grants where id=p_grant and profile_id=p_actor and auth_session=p_session
  and role='speaker' and published_at is not null and attempt_limit>=p_frames;
 if not found then return false; end if;$old$,
   $new$select * into g from erp_private.ptt_relay_grants where id=p_grant and profile_id=p_actor and auth_session=p_session
  and role='speaker' and published_at is not null and attempt_limit>=p_frames;
 if not found then return false; end if;
 if g.manual_deployment is not null then
  if g.manual_deployment is distinct from p_deployment or g.manual_boot is distinct from p_boot then return false; end if;
 else
  select * into h from erp_private.ptt_relay_window_active();
  if not found or h.deployment_id is distinct from p_deployment or not exists(select from erp_private.ptt_relay_window
    where funding_permit=h.funding_permit and boot_id=p_boot) then return false; end if;
 end if;$new$),
  ('erp_private.ptt_control(jsonb,uuid)',
   $old$if exists(select from erp_private.ptt_relay_window) then$old$,
   $new$if exists(select from erp_private.ptt_manual_relay_runtime) then
    if op='press' or (op in ('join','status','monitorLive') and not exists(
     select from erp_comm_cost.reservation r where r.permit_id=p_permit and erp_comm_cost.manual_permit_current(r.permit_id)
      and erp_private.ptt_manual_relay_current(r.host_deployment_id))) then
     raise sqlstate 'PT503' using message='Relay transport unavailable';
    end if;
   elsif exists(select from erp_private.ptt_relay_window) then$new$),
  ('erp_private.ptt_control(jsonb,uuid)',
   $old$case when exists(select from erp_private.ptt_relay_window) then erp_private.ptt_relay_source_ready(z.id)$old$,
   $new$case when exists(select from erp_private.ptt_relay_window) or exists(select from erp_private.ptt_manual_relay_runtime) then erp_private.ptt_relay_source_ready(z.id)$new$),
  ('erp_private.ptt_control(jsonb,uuid)',
   $old$case when exists(select from erp_private.ptt_relay_window) then erp_private.ptt_relay_source_ready(l.id)$old$,
   $new$case when exists(select from erp_private.ptt_relay_window) or exists(select from erp_private.ptt_manual_relay_runtime) then erp_private.ptt_relay_source_ready(l.id)$new$),
  ('erp_private.ptt_legacy_provider(text,jsonb)',
   $old$if exists(select from erp_private.ptt_relay_window) then$old$,
   $new$if exists(select from erp_private.ptt_relay_window) or exists(select from erp_private.ptt_manual_relay_runtime) then$new$),
  ('public.erp_ptt_provider_v1(text,jsonb)',
   $old$and exists(select from erp_private.ptt_relay_window) then$old$,
   $new$and (exists(select from erp_private.ptt_relay_window) or exists(select from erp_private.ptt_manual_relay_runtime)) then$new$),
  ('erp_private.ptt_recording_ready(uuid,bigint,uuid)',
   $old$select exists(select from erp_private.ptt_recordings r join erp_private.ptt_leases l on l.id=r.lease_id$old$,
   $new$select exists(select from erp_private.ptt_recordings r join erp_private.ptt_leases l on l.id=r.lease_id
  join erp_comm_cost.reservation v on v.permit_id=r.preflight_permit
  join erp_private.ptt_relay_grants g on g.lease_id=r.lease_id and g.role='speaker'
  join erp_private.ptt_phones f on f.profile_id=l.profile_id and f.epoch=l.epoch and f.auth_session=r.source_session
  where l.id=p_lease and l.profile_id=p_profile and l.epoch=p_epoch and not r.failed
   and l.ended_at is null and l.expires_at>clock_timestamp() and erp_private.ptt_eligible(l.channel_id,p_profile,p_epoch)
   and v.feature='ptt_replay' and v.scope='communications' and v.host_deployment_id=g.manual_deployment
   and v.actor_id=p_profile::text and v.actor_session=r.source_session and v.liability_ends_at is null
   and v.consumed_at is not null and v.settled_at is null and erp_comm_cost.manual_permit_current(v.permit_id)
   and erp_private.ptt_manual_relay_current(g.manual_deployment,g.manual_boot,g.manual_generation))
 or exists(select from erp_private.ptt_recordings r join erp_private.ptt_leases l on l.id=r.lease_id$new$),
  ('erp_private.ptt_recording_ready(uuid,bigint,uuid)',
   $old$and owner_profile.status='active' and not owner_profile.must_change_password$old$,
   $new$and not erp_comm_cost.is_manual_permit(v.permit_id) and owner_profile.status='active' and not owner_profile.must_change_password$new$),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$where source.lease_id=rid and source.role='speaker')$old$,
   $new$where source.lease_id=rid and source.role='speaker' and source.manual_deployment is null)$new$),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$if (erp_comm_cost.cleanup('bind_cleanup',jsonb_build_object('permitId',p_permit,'endpoint','discard_partial_upload','resourceId',stage.id))->>'ok')::boolean is not true
    then raise sqlstate 'PT503' using message='Recording cleanup not funded'; end if;
   perform erp_private.ptt_relay_claim_recording_drain(rid,p_permit,stage.cleanup_after);$old$,
   $new$if erp_comm_cost.is_manual_permit(p_permit) then
    if not exists(select from erp_private.ptt_relay_grants g join erp_comm_cost.reservation v on v.permit_id=p_permit
      where g.lease_id=rid and g.role='speaker' and g.manual_deployment=v.host_deployment_id
       and erp_private.ptt_manual_relay_current(g.manual_deployment,g.manual_boot,g.manual_generation)) then
     raise sqlstate 'PT503' using message='Recording cleanup unavailable';
    end if;
    perform erp_comm_cost.bind_manual_cleanup(p_permit,stage.id::text,p_request,'ptt_replay');
   else
    if exists(select from erp_private.ptt_relay_grants g where g.lease_id=rid and g.role='speaker' and g.manual_deployment is not null)
     or (erp_comm_cost.cleanup('bind_cleanup',jsonb_build_object('permitId',p_permit,'endpoint','discard_partial_upload','resourceId',stage.id))->>'ok')::boolean is not true
     then raise sqlstate 'PT503' using message='Recording cleanup not funded'; end if;
    perform erp_private.ptt_relay_claim_recording_drain(rid,p_permit,stage.cleanup_after);
   end if;$new$),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$if not found then raise sqlstate 'PT409'; end if;
  if (case when exists(select from erp_private.ptt_relay_grants g$old$,
   $new$if not found then raise sqlstate 'PT409'; end if;
  if erp_comm_cost.is_manual_permit(stage.permit_id) then
   if not exists(select from erp_private.ptt_relay_grants g join erp_comm_cost.reservation v on v.permit_id=p_permit
     where g.lease_id=rid and g.role='speaker' and g.manual_deployment=v.host_deployment_id
      and erp_comm_cost.is_manual_permit(v.permit_id)
      and erp_private.ptt_manual_relay_current(g.manual_deployment,g.manual_boot,g.manual_generation)) then raise sqlstate 'PT503'; end if;
   perform erp_comm_cost.record_manual_usage('ptt_replay',
    (select host_deployment_id from erp_comm_cost.reservation where permit_id=p_permit),'recording_bytes',(a->>'byteSize')::bigint);
  end if;
  if (case when exists(select from erp_private.ptt_relay_grants g$new$),
  ('erp_private.ptt_recording_storage_fence()',
   $old$if stage.cleanup_attempt is not null or stage.expires_at<=clock_timestamp() then raise sqlstate '42501'; end if;$old$,
   $new$if stage.cleanup_attempt is not null or stage.expires_at<=clock_timestamp()
   or (erp_comm_cost.is_manual_permit(stage.permit_id) and not erp_comm_cost.manual_permit_current(stage.permit_id))
   then raise sqlstate '42501'; end if;$new$),
  ('public.erp_ptt_recording_cleanup_v1(uuid,uuid,uuid,boolean)',
   $old$where candidate.cleanup_after<=clock_timestamp() and candidate.expires_at<=clock_timestamp()$old$,
   $new$where candidate.cleanup_after<=clock_timestamp() and candidate.expires_at<=clock_timestamp()
     and not erp_comm_cost.is_manual_permit(candidate.permit_id)$new$)
 ) patches(signature,needle,replacement)
 loop
  source:=coalesce(definitions->>item.signature,
   replace(pg_get_functiondef(item.signature::regprocedure),E'\r\n',E'\n'));
  matches:=(length(source)-length(replace(source,item.needle,'')))/length(item.needle);
  if matches<>1 then raise exception 'Unexpected continuous relay predecessor for % (%)',item.signature,item.needle;end if;
  definitions:=jsonb_set(definitions,array[item.signature],to_jsonb(replace(source,item.needle,item.replacement)));
 end loop;
 for item in select value from jsonb_each_text(definitions) loop
  execute item.value;
 end loop;
end $manual_relay$;

revoke all on function erp_private.ptt_manual_relay_current(uuid,uuid,bigint),
 erp_private.ptt_manual_relay_permit_current(erp_private.ptt_relay_grants),
 public.erp_ptt_manual_recording_claim(uuid,uuid,uuid),
 public.erp_ptt_manual_recording_finish(uuid,uuid,uuid,uuid,uuid,boolean)
 from public,anon,authenticated,service_role;
grant execute on function public.erp_ptt_manual_recording_claim(uuid,uuid,uuid),
 public.erp_ptt_manual_recording_finish(uuid,uuid,uuid,uuid,uuid,boolean) to service_role;

commit;
