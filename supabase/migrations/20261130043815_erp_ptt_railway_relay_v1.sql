-- Bounded Railway PTT transport. This migration enrolls no window, grant, or worker.
begin;

-- A private enrollment selects the transport for the pilot even after a stop. This
-- deliberately prevents automatic failover to Cloudflare or reuse after a restart.
create table erp_private.ptt_relay_window (
 singleton boolean primary key default true check (singleton),
 funding_permit uuid not null unique references erp_comm_cost.host_window(funding_permit),
 boot_id uuid,
 enabled boolean not null default false,
 review_evidence text not null check (length(btrim(review_evidence)) between 1 and 2048)
);

create function erp_private.ptt_relay_check_enrollment() returns trigger
language plpgsql set search_path='' as $$
begin
 if tg_op='DELETE' then
  raise sqlstate '22023' using message='Relay transport selection cannot be removed';
 elsif tg_op='UPDATE' then
  if new.funding_permit is distinct from old.funding_permit
     or new.review_evidence is distinct from old.review_evidence
     or (new.enabled and not old.enabled)
     or (old.boot_id is distinct from new.boot_id and (old.boot_id is not null or not new.enabled)) then
   raise sqlstate '22023' using message='Relay enrollment is immutable except for initial boot and stop';
  end if;
 else
  perform erp_private.ptt_lock();
  if not new.enabled or new.boot_id is not null
     or not exists(select from erp_comm_cost.host_window h where h.funding_permit=new.funding_permit
       and erp_comm_cost.host_window_funded(h,true) and h.admission_ends_at>clock_timestamp())
     or exists(select from erp_private.ptt_endpoints where phase<>'closed')
     or exists(select from erp_private.ptt_leases where ended_at is null) then
   raise sqlstate '22023' using message='Relay requires an active funded host and completed previous media';
  end if;
 end if;
 return new;
end $$;

create trigger ptt_relay_window_immutable before insert or update or delete on erp_private.ptt_relay_window
 for each row execute function erp_private.ptt_relay_check_enrollment();

create function erp_private.ptt_relay_window_active(p_tail interval default interval '0 seconds')
returns setof erp_comm_cost.host_window
language sql volatile set search_path='' as $$
 select h.* from erp_private.ptt_relay_window m join erp_comm_cost.host_window h using(funding_permit)
 where m.enabled and h.admission_ends_at>clock_timestamp()+p_tail
 and erp_comm_cost.host_window_funded(h,true)
 and exists(select from erp_private.ptt_feature_gate where feature='ptt_live' and enabled)
 and exists(select from erp_private.ptt_recording_gate where enabled)
 and not exists(select from erp_comm_cost.pause where scope='communications' and feature in ('ptt_live','ptt_replay'))
$$;

create table erp_private.ptt_relay_grants (
 id uuid primary key default gen_random_uuid(),
 frame_auth_key uuid not null default gen_random_uuid(),
 lease_id uuid not null references erp_private.ptt_leases,
 funding_permit uuid not null references erp_private.ptt_relay_window(funding_permit),
 permit_id uuid not null unique references erp_comm_cost.reservation(permit_id),
 profile_id bigint not null,
 auth_session uuid not null,
 epoch uuid not null,
 membership_episode bigint not null references erp_private.ptt_memberships,
 phone_generation bigint not null,
 role text not null check (role in ('speaker','listener')),
 attempt_limit integer not null check (attempt_limit between 1 and 480),
 expires_at timestamptz not null,
 published_at timestamptz,
 sealed_frames integer check (sealed_frames between 1 and 240 and sealed_frames<=attempt_limit),
 sealed_sha256 text check (sealed_sha256 ~ '^[0-9a-f]{64}$'),
 check ((sealed_frames is null)=(sealed_sha256 is null)),
 unique(lease_id,profile_id,epoch,role),
 check (role='speaker' or (published_at is null and sealed_frames is null))
);
create unique index ptt_relay_one_speaker on erp_private.ptt_relay_grants(lease_id) where role='speaker';

-- Membership, phone state, current scopes and login all come from ERP, including for service checks.
create function erp_private.ptt_relay_member(p_channel uuid,p_profile bigint,p_session uuid,p_epoch uuid)
returns table(episode bigint,generation bigint) language sql stable set search_path='' as $$
 select m.id,f.connection_generation
 from erp_private.ptt_current_memberships m join erp_private.ptt_phones f using(profile_id)
 join erp_private.ptt_channels c on c.id=m.channel_id
 where m.channel_id=p_channel and m.profile_id=p_profile and f.epoch=p_epoch and f.auth_session=p_session
 and not c.archived and erp_private.ptt_eligible(p_channel,p_profile,p_epoch)
 and exists(select from erp_private.ptt_current_admissions a where a.channel_id=p_channel
   and a.profile_id=p_profile and a.epoch=p_epoch and a.live)
$$;

create function erp_private.ptt_relay_proof(p_op text,p_operation text,p_deployment uuid)
returns boolean language sql volatile set search_path='' as $$
 select p_op in ('ptt.relay.press','ptt.relay.listen','ptt.join','ptt.status','ptt.monitorLive')
 and exists(select from erp_private.ptt_relay_window_active() h
  join erp_private.ptt_relay_window w using(funding_permit)
  join erp_comm_cost.host_proof_link l using(funding_permit)
  join erp_comm_cost.command_envelope e on e.template_id=l.operation_id
  where p_deployment=h.deployment_id and w.boot_id is not null and l.operation_id=p_operation
  and e.scope='communications' and e.feature='ptt_live' and e.command_op=p_op and e.enabled)
$$;

-- Attempt counts come from the physically held, positively priced rows of the
-- exact operation. Missing bytes, zero-price rows or modified holds yield no cap.
create function erp_private.ptt_relay_attempt_limit(p_permit uuid)
returns integer language sql volatile set search_path='' as $$
 with held as (
  select c.unit,m.upper_units,m.upper_micros
  from erp_comm_cost.reservation r join erp_comm_cost.meter m using(operation_id)
  join erp_comm_cost.capacity c on c.id=m.capacity_id
  join erp_comm_cost.unit_hold h on h.permit_id=r.permit_id and h.capacity_id=c.id
  where r.permit_id=p_permit and m.dimension='railway' and c.dimension='railway'
  and m.upper_micros>0 and m.complete and m.upper_units=h.units
  and c.enabled and c.valid_from<=clock_timestamp() and c.valid_until>clock_timestamp()
  and m.valid_until>clock_timestamp() and m.covered_until>clock_timestamp()
  and c.unit in ('funded_ptt_relay_frame_attempts','network_egress_bytes')
 ), bounds as (
  select min(upper_units) filter(where unit='funded_ptt_relay_frame_attempts') attempts,
         min(upper_units) filter(where unit='network_egress_bytes') bytes
  from held
  having count(*) filter(where unit='funded_ptt_relay_frame_attempts')=1
     and count(*) filter(where unit='network_egress_bytes')=1
 )
 select attempts::integer from bounds where attempts between 1 and 480
  and attempts=trunc(attempts) and bytes>=8000*attempts
$$;

create function erp_private.ptt_relay_permit_current(p_grant erp_private.ptt_relay_grants,p_host erp_comm_cost.host_window)
returns boolean language sql volatile set search_path='' as $$
 select exists(select from erp_comm_cost.reservation r join erp_comm_cost.proof p using(operation_id)
 join erp_comm_cost.host_proof_link l using(operation_id)
 where r.permit_id=p_grant.permit_id and p_grant.funding_permit=p_host.funding_permit
 and l.funding_permit=p_host.funding_permit and r.host_deployment_id=p_host.deployment_id
 and r.approval_id=p_host.approval_id and p.approval_id=r.approval_id and r.reserved_micros>0
 and r.scope='communications' and r.feature='ptt_live' and r.liability_ends_at is null
 and r.actor_id=p_grant.profile_id::text and r.actor_session=p_grant.auth_session
 and r.consumed_at is not null and r.settled_at is null
 and r.expires_at>clock_timestamp() and p.valid_until>clock_timestamp() and p.operational_stop_by>clock_timestamp()
 and erp_comm_cost.host_reservation_covered(r) and erp_comm_cost.permit_baseline_current(r.permit_id)
 and erp_private.ptt_relay_attempt_limit(r.permit_id)=p_grant.attempt_limit)
$$;

create function erp_private.ptt_relay_grant_current(p_grant erp_private.ptt_relay_grants,p_floor erp_private.ptt_leases,
 p_host erp_comm_cost.host_window)
returns boolean language sql volatile set search_path='' as $$
 select coalesce(p_grant.lease_id=p_floor.id and p_grant.expires_at>clock_timestamp()
 and p_floor.ended_at is null and p_floor.expires_at>clock_timestamp()
 and erp_private.ptt_relay_permit_current(p_grant,p_host)
 and exists(select from erp_private.ptt_relay_member(p_floor.channel_id,p_grant.profile_id,p_grant.auth_session,p_grant.epoch) m
   where m.episode=p_grant.membership_episode and m.generation=p_grant.phone_generation),false)
$$;

create function erp_private.ptt_relay_source_ready(p_lease uuid) returns boolean
language sql volatile set search_path='' as $$
 select exists(select from erp_private.ptt_relay_window_active() h
 join erp_private.ptt_relay_grants g using(funding_permit)
 join erp_private.ptt_leases f on f.id=g.lease_id
 where f.id=p_lease and g.role='speaker' and g.published_at is not null
 and f.profile_id=g.profile_id and f.epoch=g.epoch
 and erp_private.ptt_relay_grant_current(g,f,h)
 and erp_private.ptt_recording_ready(f.id,f.profile_id,f.epoch))
$$;

create function public.erp_ptt_relay_capability_v1(p_deployment uuid,p_boot uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare host erp_comm_cost.host_window; pinned uuid;
begin
 if p_deployment is null or p_boot is null then return false; end if;
 select * into host from erp_private.ptt_relay_window_active();
 if not found or host.deployment_id<>p_deployment then return false; end if;
 select boot_id into pinned from erp_private.ptt_relay_window where funding_permit=host.funding_permit and enabled;
 if pinned is null then
  update erp_private.ptt_relay_window set boot_id=p_boot
   where funding_permit=host.funding_permit and enabled and boot_id is null returning boot_id into pinned;
 end if;
 return coalesce(pinned=p_boot,false);
end $$;

create function public.erp_ptt_relay_grant_v1(p_request jsonb,p_permit uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 args jsonb:=p_request->'args'; op text:=p_request->>'op';
 cid uuid:=(args->>'channelId')::uuid; phone_epoch uuid:=(args->>'epoch')::uuid;
 deployment uuid:=(args->>'deploymentId')::uuid; boot uuid:=(args->>'bootId')::uuid;
 requested_press uuid:=(args->>'pressId')::uuid; listen_id uuid:=(args->>'leaseId')::uuid;
 actor bigint; login_session uuid:=(auth.jwt()->>'session_id')::uuid;
 actor_episode bigint; actor_generation bigint; host erp_comm_cost.host_window;
 floor_row erp_private.ptt_leases; grant_row erp_private.ptt_relay_grants;
 port_role text; now_at timestamptz; limit_at timestamptz; new_lease uuid;
 episodes bigint[]; episode_limit bigint; attempts integer;
begin
 if p_request is null or jsonb_typeof(args) is distinct from 'object' or
    p_request-array['op','args']<>'{}'::jsonb or
    op is null or op not in ('ptt.relay.press','ptt.relay.listen')
    or cid is null or phone_epoch is null or deployment is null or boot is null
    or (op='ptt.relay.press' and (requested_press is null or args-array['channelId','epoch','deploymentId','bootId','pressId']<>'{}'::jsonb))
    or (op='ptt.relay.listen' and (listen_id is null or args-array['channelId','epoch','deploymentId','bootId','leaseId']<>'{}'::jsonb)) then
  raise sqlstate '22023' using message='Invalid relay command';
 end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('comms-scope-v1',0));
 perform erp_private.ptt_lock();
 actor:=erp_private.ptt_require_phone(phone_epoch);
 perform erp_private.comms_require_terms();
 select * into host from erp_private.ptt_relay_window_active();
 if not found or host.deployment_id<>deployment or not exists(select from erp_private.ptt_relay_window
   where funding_permit=host.funding_permit and boot_id=boot) then
  raise sqlstate 'PT503' using message='Relay transport unavailable';
 end if;
 perform erp_comm_cost.take_permit(p_permit,'ptt_live','communications',actor::text,p_request);
 attempts:=erp_private.ptt_relay_attempt_limit(p_permit);
 select least(r.expires_at,p.valid_until,p.operational_stop_by,host.admission_ends_at) into limit_at
 from erp_comm_cost.reservation r join erp_comm_cost.proof p using(operation_id)
 join erp_comm_cost.host_proof_link h using(operation_id)
 where r.permit_id=p_permit and h.funding_permit=host.funding_permit and r.host_deployment_id=deployment
 and r.approval_id=host.approval_id and r.liability_ends_at is null and r.reserved_micros>0;
 if attempts is null or limit_at is null or limit_at<=clock_timestamp() then
  raise sqlstate 'PT503' using message='Relay attempt allocation unavailable';
 end if;
 if op='ptt.relay.press' and exists(select from erp_private.ptt_channels c
   join erp_private.ptt_current_memberships m on m.channel_id=c.id
   where c.id=cid and c.archived and m.profile_id=actor) then
  return jsonb_build_object('granted',false,'reason','archived');
 end if;
 select * into actor_episode,actor_generation from erp_private.ptt_relay_member(cid,actor,login_session,phone_epoch);
 if not found then raise sqlstate '42501' using message='Current live channel membership required'; end if;
 perform erp_private.ptt_sweep(null,cid,actor);
 now_at:=clock_timestamp();

 if op='ptt.relay.press' then
  port_role:='speaker';
  select * into floor_row from erp_private.ptt_leases f where f.profile_id=actor and f.press_id=requested_press;
  if found then
   if floor_row.channel_id<>cid or floor_row.epoch<>phone_epoch then raise sqlstate 'PT409';end if;
   if floor_row.ended_at is not null then return jsonb_build_object('granted',false,'reason','ended');end if;
  else
   if exists(select from erp_private.ptt_leases f where (f.channel_id=cid or f.profile_id=actor) and f.ended_at is null)
      or exists(select from erp_private.ptt_press_denials d where d.profile_id=actor and d.press_id=requested_press) then
    insert into erp_private.ptt_press_denials values(actor,requested_press,cid,phone_epoch) on conflict do nothing;
    return jsonb_build_object('granted',false,'reason','busy');
   end if;
   episode_limit:=erp_comm_cost.ptt_receipt_scan_limit(p_permit,p_request);
   episodes:=array(select m.id from erp_private.ptt_current_memberships m
    where m.channel_id=cid and m.profile_id<>actor limit least(episode_limit,9223372036854775806::bigint)+1);
   new_lease:=gen_random_uuid();
   perform erp_comm_cost.require_ptt_receipt_capacity(p_permit,new_lease,cardinality(episodes),p_request);
   insert into erp_private.ptt_leases(id,channel_id,profile_id,epoch,press_id,started_at,expires_at)
   values(new_lease,cid,actor,phone_epoch,requested_press,now_at,least(now_at+interval '60 seconds',limit_at))
   returning * into floor_row;
   perform erp_private.ptt_record_open(floor_row.id,episodes);
  end if;
 else
  port_role:='listener';
  select * into floor_row from erp_private.ptt_leases where id=listen_id and channel_id=cid and profile_id<>actor;
  if not found or not erp_private.ptt_relay_source_ready(listen_id) then
   return jsonb_build_object('granted',false,'reason','ended');
  end if;
 end if;

 select * into grant_row from erp_private.ptt_relay_grants g where g.lease_id=floor_row.id
  and g.profile_id=actor and g.epoch=phone_epoch and g.role=port_role;
 if not found then
  -- Another generation of the selected phone needs a new floor; a former member's
  -- immutable grant cannot be rebound to another membership or permit.
  if port_role='speaker' and floor_row.id is distinct from new_lease then raise sqlstate 'PT409';end if;
  insert into erp_private.ptt_relay_grants(lease_id,funding_permit,permit_id,profile_id,auth_session,
    epoch,membership_episode,phone_generation,role,attempt_limit,expires_at)
  values(floor_row.id,host.funding_permit,p_permit,actor,login_session,
    phone_epoch,actor_episode,actor_generation,port_role,attempts,least(floor_row.expires_at,limit_at))
  returning * into grant_row;
 end if;
 if not erp_private.ptt_relay_grant_current(grant_row,floor_row,host) then
  raise sqlstate 'PT503' using message='Relay grant unavailable';
 end if;
 return jsonb_build_object('granted',true,'grantId',grant_row.id,'leaseId',floor_row.id,
  'channelId',cid,'epoch',phone_epoch,'membershipEpisode',grant_row.membership_episode::text,
  'frameAuthKey',grant_row.frame_auth_key,'expiresAt',grant_row.expires_at,'admissionEndsAt',host.admission_ends_at,'attemptLimit',grant_row.attempt_limit);
end $$;


create function public.erp_ptt_relay_check_v1(p_grant uuid,p_actor bigint,p_session uuid,p_deployment uuid,p_boot uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare g erp_private.ptt_relay_grants; f erp_private.ptt_leases; h erp_comm_cost.host_window;
begin
 perform pg_advisory_xact_lock_shared(hashtextextended('comms-scope-v1',0));
 perform pg_advisory_xact_lock_shared(163487665,12);
 select * into h from erp_private.ptt_relay_window_active();
 if not found or h.deployment_id is distinct from p_deployment or p_boot is null
    or not exists(select from erp_private.ptt_relay_window where funding_permit=h.funding_permit and boot_id=p_boot) then
  return false;
 end if;
 select * into g from erp_private.ptt_relay_grants where id=p_grant and profile_id=p_actor and auth_session=p_session;
 if not found then return false; end if;
 select * into f from erp_private.ptt_leases where id=g.lease_id;
 if not erp_private.ptt_relay_grant_current(g,f,h) then return false; end if;
 if g.role='speaker' then
  return f.profile_id=g.profile_id and f.epoch=g.epoch and erp_private.ptt_recording_ready(f.id,f.profile_id,f.epoch);
 end if;
 return f.profile_id<>g.profile_id and erp_private.ptt_relay_source_ready(f.id);
end $$;


create function public.erp_ptt_relay_authorize_frame_v1(p_grant uuid,p_deployment uuid,p_boot uuid,p_frame_key uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare actor bigint; login_session uuid:=(auth.jwt()->>'session_id')::uuid;
begin
 -- A bearer alone must not reach the frame checks through a separately metered
 -- PostgREST path. The trusted app host holds this capability after spending an
 -- attempt in its process-local counter; it is never included in client tickets.
 select g.profile_id into actor from erp_private.ptt_relay_grants g
 join public.user_profiles u on u.id=g.profile_id and u.auth_user_id=auth.uid()
 where g.id=p_grant and g.frame_auth_key=p_frame_key and g.auth_session=login_session;
 if not found then raise insufficient_privilege; end if;
 if public.f03_current_session_valid() is not true or erp_private.business_principal_is_active() is not true then
  return false;
 end if;
 return public.erp_ptt_relay_check_v1(p_grant,actor,login_session,p_deployment,p_boot);
end $$;

create function public.erp_ptt_relay_publish_v1(p_grant uuid,p_actor bigint,p_session uuid,p_deployment uuid,p_boot uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare g erp_private.ptt_relay_grants; marked_at timestamptz;
begin
 perform pg_advisory_xact_lock_shared(hashtextextended('comms-scope-v1',0));
 perform erp_private.ptt_lock();
 if not public.erp_ptt_relay_check_v1(p_grant,p_actor,p_session,p_deployment,p_boot) then return false; end if;
 select * into g from erp_private.ptt_relay_grants where id=p_grant and role='speaker';
 if not found then return false; end if;
 if g.published_at is not null then return true; end if;
 marked_at:=clock_timestamp();
 update erp_private.ptt_recordings set published_at=marked_at where lease_id=g.lease_id
  and source_session=p_session and published_at is null and not failed and verified_at is null;
 if not found then return false; end if;
 update erp_private.ptt_relay_grants set published_at=marked_at where id=g.id;
 return true;
end $$;

create function public.erp_ptt_relay_seal_v1(p_grant uuid,p_actor bigint,p_session uuid,p_deployment uuid,p_boot uuid,p_frames integer,p_sha256 text)
returns boolean language plpgsql security definer set search_path='' as $$
declare g erp_private.ptt_relay_grants; f erp_private.ptt_leases; h erp_comm_cost.host_window;
begin
 if p_frames is null or p_frames not between 1 and 240 or p_boot is null
    or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then return false; end if;
 perform pg_advisory_xact_lock_shared(hashtextextended('comms-scope-v1',0));
 perform erp_private.ptt_lock();
 select * into h from erp_private.ptt_relay_window_active();
 if not found or h.deployment_id is distinct from p_deployment or not exists(select from erp_private.ptt_relay_window
   where funding_permit=h.funding_permit and boot_id=p_boot) then return false; end if;
 select * into g from erp_private.ptt_relay_grants where id=p_grant and profile_id=p_actor and auth_session=p_session
  and role='speaker' and published_at is not null and attempt_limit>=p_frames;
 if not found then return false; end if;
 select * into f from erp_private.ptt_leases where id=g.lease_id and profile_id=p_actor and epoch=g.epoch
  and end_reason in ('released','expired') and ended_at>=g.published_at;
 if not found or p_frames*250>extract(epoch from f.ended_at-f.started_at)*1000+250
    or not erp_private.ptt_relay_permit_current(g,h)
    or not exists(select from erp_private.ptt_relay_member(f.channel_id,p_actor,p_session,g.epoch) m
      where m.episode=g.membership_episode and m.generation=g.phone_generation)
    or not exists(select from erp_private.ptt_recordings r where r.lease_id=f.id and not r.failed
      and r.source_session=p_session and r.published_at=g.published_at) then return false; end if;
 if g.sealed_frames is not null then return g.sealed_frames=p_frames and g.sealed_sha256=p_sha256; end if;
 update erp_private.ptt_relay_grants set sealed_frames=p_frames,sealed_sha256=p_sha256 where id=g.id;
 return true;
end $$;

create function erp_private.ptt_relay_recording_matches(p_lease uuid,p_duration integer,p_size integer,p_sha256 text)
returns boolean language sql stable set search_path='' as $$
 select coalesce((select g.sealed_frames*250=p_duration and g.sealed_frames*8000+44=p_size and g.sealed_sha256=p_sha256
   from erp_private.ptt_relay_grants g where g.lease_id=p_lease and g.role='speaker'),false)
$$;

-- Upgrade the installed functions without replacing their unrelated branches or
-- privileges. The exact anchors must each occur once in the installed predecessor.
do $relay_patch$
declare item record; source text; pos integer;
begin
 for item in select * from (values
  ('erp_comm_cost.ptt_receipt_scan_limit(uuid,jsonb)',
   $old$and p_command->>'op'='ptt.press'$old$,
   $new$and p_command->>'op' in ('ptt.press','ptt.relay.press')$new$),
  ('erp_comm_cost.command(text,jsonb)',
   $old$if f in ('ptt_live','media_upload') and not exists(select from erp_comm_cost.cleanup_limit l where l.operation_id=source_op$old$,
   $new$if f in ('ptt_live','media_upload') and not
       (f='ptt_live' and erp_private.ptt_relay_proof(p_payload#>>'{binding,command,op}',source_op,nullif(p_payload->>'hostDeploymentId','')::uuid))
       and not exists(select from erp_comm_cost.cleanup_limit l where l.operation_id=source_op$new$),
  ('erp_comm_cost.command(text,jsonb)',
   $old$if f='ptt_live' and p_payload->'binding'->'command'->>'op'='ptt.press' and$old$,
   $new$if f='ptt_live' and p_payload#>>'{binding,command,op}' in ('ptt.press','ptt.relay.press') and$new$),
  ('erp_comm_cost.command(text,jsonb)',
   $old$when f='ptt_live' then array['sfu_turn']$old$,
   $new$when f='ptt_live' and erp_private.ptt_relay_proof(p_payload#>>'{binding,command,op}',source_op,nullif(p_payload->>'hostDeploymentId','')::uuid)
      then array[]::text[] when f='ptt_live' then array['sfu_turn']$new$),
  ('erp_comm_cost.command(text,jsonb)',
   $old$where l.operation_id=source_op and p_payload->'binding'->'command'->>'op'='ptt.press';$old$,
   $new$where l.operation_id=source_op and p_payload#>>'{binding,command,op}' in ('ptt.press','ptt.relay.press');$new$),
  ('erp_private.ptt_control(jsonb,uuid)',
   $old$if op in('join','press','monitorLive') and erp_private.ptt_ready_worker(clock_timestamp()+interval '61 seconds') is null then$old$,
   $new$if exists(select from erp_private.ptt_relay_window) then
    if op='press' or (op in ('join','status','monitorLive') and not exists(
     select from erp_private.ptt_relay_window_active() h join erp_private.ptt_relay_window selected_window using(funding_permit)
     join erp_comm_cost.reservation p0 on p0.permit_id=p_permit and p0.host_deployment_id=h.deployment_id
     join erp_comm_cost.host_proof_link p1 on p1.operation_id=p0.operation_id and p1.funding_permit=h.funding_permit
     where selected_window.boot_id is not null and p0.approval_id=h.approval_id)) then
     raise sqlstate 'PT503' using message='Relay transport unavailable';
    end if;
   elsif op in('join','press','monitorLive') and erp_private.ptt_ready_worker(clock_timestamp()+interval '61 seconds') is null then$new$),
  ('erp_private.ptt_control(jsonb,uuid)',
   $old$'mediaReady',exists(select from erp_private.ptt_endpoints xpub where xpub.lease_id=z.id and xpub.phase='published' and not xpub.dirty and xpub.deadline>clock_timestamp())$old$,
   $new$'mediaReady',case when exists(select from erp_private.ptt_relay_window) then erp_private.ptt_relay_source_ready(z.id)
      else exists(select from erp_private.ptt_endpoints xpub where xpub.lease_id=z.id and xpub.phase='published' and not xpub.dirty and xpub.deadline>clock_timestamp()) end$new$),
  ('erp_private.ptt_control(jsonb,uuid)',
   $old$'mediaReady',exists(select from erp_private.ptt_endpoints xpub where xpub.lease_id=l.id and xpub.phase='published' and not xpub.dirty and xpub.deadline>clock_timestamp())$old$,
   $new$'mediaReady',case when exists(select from erp_private.ptt_relay_window) then erp_private.ptt_relay_source_ready(l.id)
      else exists(select from erp_private.ptt_endpoints xpub where xpub.lease_id=l.id and xpub.phase='published' and not xpub.dirty and xpub.deadline>clock_timestamp()) end$new$),
  ('public.erp_ptt_provider_v1(text,jsonb)',
   $old$perform erp_private.ptt_require_gate('ptt_live');$old$,
   $new$if exists(select from erp_private.ptt_relay_window) then
    raise sqlstate 'PT503' using message='Relay transport selected';
   end if;
   perform erp_private.ptt_require_gate('ptt_live');$new$),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$if op='pttRecording.prepare' then return jsonb_build_object('state','ready','id',rid); end if;$old$,
   $new$if exists(select from erp_private.ptt_relay_grants g where g.lease_id=rid and g.role='speaker' and g.sealed_frames is null)
    then raise sqlstate 'PT409' using message='Relay recording has not sealed'; end if;
   if op='pttRecording.prepare' then return jsonb_build_object('state','ready','id',rid); end if;$new$),
  ('public.erp_ptt_recording_v1(jsonb,uuid)',
   $old$if abs(extract(epoch from l.ended_at-r.published_at)*1000-(a->>'durationMs')::int)>2000$old$,
   $new$if (case when exists(select from erp_private.ptt_relay_grants g where g.lease_id=rid and g.role='speaker')
    then not erp_private.ptt_relay_recording_matches(rid,(a->>'durationMs')::int,(a->>'byteSize')::int,a->>'sha256')
    else abs(extract(epoch from l.ended_at-r.published_at)*1000-(a->>'durationMs')::int)>2000 end)$new$)
 ) patches(signature,needle,replacement)
 loop
  source:=pg_get_functiondef(item.signature::regprocedure);
  pos:=strpos(source,item.needle);
  if pos=0 or strpos(substr(source,pos+length(item.needle)),item.needle)>0 then
   raise exception 'Unexpected relay predecessor for % (%)',item.signature,item.needle;
  end if;
  execute replace(source,item.needle,item.replacement);
 end loop;
end $relay_patch$;

alter table erp_private.ptt_relay_window enable row level security;
alter table erp_private.ptt_relay_grants enable row level security;
revoke all on erp_private.ptt_relay_window,erp_private.ptt_relay_grants from public,anon,authenticated,service_role;
revoke all on function
 erp_private.ptt_relay_check_enrollment(),erp_private.ptt_relay_window_active(interval),
 erp_private.ptt_relay_member(uuid,bigint,uuid,uuid),erp_private.ptt_relay_proof(text,text,uuid),
 erp_private.ptt_relay_attempt_limit(uuid),
 erp_private.ptt_relay_permit_current(erp_private.ptt_relay_grants,erp_comm_cost.host_window),
 erp_private.ptt_relay_grant_current(erp_private.ptt_relay_grants,erp_private.ptt_leases,erp_comm_cost.host_window),
 erp_private.ptt_relay_source_ready(uuid),erp_private.ptt_relay_recording_matches(uuid,integer,integer,text),
 public.erp_ptt_relay_capability_v1(uuid,uuid),public.erp_ptt_relay_grant_v1(jsonb,uuid),
 public.erp_ptt_relay_authorize_frame_v1(uuid,uuid,uuid,uuid),
 public.erp_ptt_relay_check_v1(uuid,bigint,uuid,uuid,uuid),public.erp_ptt_relay_publish_v1(uuid,bigint,uuid,uuid,uuid),
 public.erp_ptt_relay_seal_v1(uuid,bigint,uuid,uuid,uuid,integer,text)
 from public,anon,authenticated,service_role;
grant execute on function public.erp_ptt_relay_grant_v1(jsonb,uuid),
 public.erp_ptt_relay_authorize_frame_v1(uuid,uuid,uuid,uuid) to authenticated;
grant execute on function public.erp_ptt_relay_capability_v1(uuid,uuid),
 public.erp_ptt_relay_check_v1(uuid,bigint,uuid,uuid,uuid),public.erp_ptt_relay_publish_v1(uuid,bigint,uuid,uuid,uuid),
 public.erp_ptt_relay_seal_v1(uuid,bigint,uuid,uuid,uuid,integer,text) to service_role;

commit;

