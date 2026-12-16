begin;
update erp_comm_cost.authority set owner_auth_id=lpad('1',32,'0')::uuid,owner_binding_evidence='synthetic local fixture';
update erp_private.comms_chat_gate set enabled=true;
insert into erp_private.comms_policy_versions values('synthetic',true);
insert into erp_private.comms_policy_acceptances select id,'synthetic',now() from public.user_profiles;

do $fixture$
declare
  service uuid:=gen_random_uuid();environment uuid:=gen_random_uuid();deployment uuid:=gen_random_uuid();
  owner uuid:=lpad('1',32,'0')::uuid;session uuid:=lpad('2',32,'0')::uuid;
  installation uuid:=gen_random_uuid(); conversation uuid:=gen_random_uuid();
  active_message uuid:=gen_random_uuid();blocked_message uuid:=gen_random_uuid();expired_message uuid:=gen_random_uuid();
  token text:=repeat('synthetic-token-',3); registration jsonb; unregistration jsonb; permit uuid;
  base jsonb:=jsonb_build_object('deploymentId',deployment,'sos',true);
  claim jsonb; args jsonb; payload jsonb; previous_job uuid;
  channel uuid:=gen_random_uuid();epoch uuid:=gen_random_uuid();recipient_epoch uuid:=gen_random_uuid();
  incident uuid:=gen_random_uuid();cancel_source uuid;cancellation_event uuid;receipt jsonb;
begin
  if has_function_privilege('authenticated','public.erp_notification_continuous_worker(text,jsonb)','EXECUTE')
     or has_function_privilege('anon','public.erp_notification_continuous_control_read(text,uuid,bigint,bigint,uuid,uuid,boolean)','EXECUTE')
     or has_function_privilege('authenticated','public.erp_notification_continuous_unregister(jsonb,bigint,uuid,uuid)','EXECUTE')
     or not has_function_privilege('service_role','public.erp_notification_continuous_worker(text,jsonb)','EXECUTE') then
    raise exception 'worker privilege';
  end if;
  if public.erp_notification_continuous_worker('status',base) is not null then raise exception 'installation enabled worker';end if;
  perform erp_comm_cost.activate_manual_authorization(owner,service,environment,array['push','sos']::erp_comm_cost.feature[],'Synthetic current owner');
  if public.erp_comm_manual_deployment(service,environment,deployment) is not true then raise exception 'deployment enrollment';end if;
  if public.erp_notification_continuous_worker('status',base) is distinct from 'true' then raise exception 'worker readiness';end if;

  registration:=jsonb_build_object('op','notifications.registerDevice','args',jsonb_build_object(
    'installation',installation,'token',token,'clientMutationId',gen_random_uuid()));
  permit:=(public.erp_comm_budget_command('reserve',jsonb_build_object('scope','communications','feature','push',
    'operationId','synthetic-test-registration','actorId','2','upperBoundMicros','0','liabilityEndsAt',now()+interval '120 seconds',
    'hostServiceId',service,'hostEnvironmentId',environment,'hostDeploymentId',deployment,
    'binding',jsonb_build_object('actorSessionId',session,'command',registration)))->>'permitId')::uuid;
  perform set_config('test.actor','2',true);
  if (public.erp_notification_center(registration,permit)->>'registered')::boolean is not true then raise exception 'manual device opt-in';end if;

  insert into erp_private.chat_conversations(id,kind,direct_low,direct_high,creator,latest_seq) values(conversation,'direct',2,3,3,3);
  insert into erp_private.chat_memberships(conversation,profile_id) values(conversation,2),(conversation,3);
  insert into erp_private.chat_messages(id,conversation,seq,sender,body,sent_at) values
    (expired_message,conversation,1,3,'expired',clock_timestamp()-interval '25 hours'),
    (active_message,conversation,2,3,'private fixture message',clock_timestamp());
  perform public.erp_notification_continuous_worker('project',base);
  if exists(select from erp_private.notification_inbox where source=expired_message) then raise exception 'stale message projection';end if;
  claim:=public.erp_notification_continuous_worker('claim',base);
  if claim->>'profileId' is distinct from '2' then raise exception 'recipient claim';end if;
  args:=base||jsonb_build_object('jobId',claim->'jobId','lease',claim->'lease');
  if public.erp_notification_continuous_worker('claim',base) is not null then raise exception 'duplicate claim';end if;
  if public.erp_notification_continuous_worker('prepare',args||jsonb_build_object('deploymentId',gen_random_uuid())) is not null then
    raise exception 'foreign deployment claim';
  end if;
  if public.erp_notification_continuous_worker('prepare',args) is distinct from 'true' then raise exception 'prepare';end if;
  payload:=public.erp_notification_continuous_worker('confirm',args);
  if payload->>'label' is distinct from 'User 3' or payload->>'category' is distinct from 'direct'
     or payload->>'accountId' is distinct from session::text or payload ?| array['body','path','location','conversationId'] then
    raise exception 'wrong or over-broad push data %',payload-'token';
  end if;
  if public.erp_notification_continuous_worker('confirm',args) is not null then raise exception 'duplicate confirmation';end if;
  if public.erp_notification_continuous_worker('finish',args||'{"outcome":"accepted"}') is distinct from 'true' then raise exception 'acceptance';end if;
  if not exists(select from erp_comm_cost.manual_usage where feature='push' and operation='notification_delivery_accepted' and units=1) then
    raise exception 'accepted receipt missing';
  end if;

  insert into erp_private.chat_messages(id,conversation,seq,sender,body) values(blocked_message,conversation,3,3,'blocked');
  perform public.erp_notification_continuous_worker('project',base);
  claim:=public.erp_notification_continuous_worker('claim',base);
  previous_job:=(claim->>'jobId')::uuid;
  args:=base||jsonb_build_object('jobId',previous_job,'lease',claim->'lease');
  perform public.erp_notification_continuous_worker('prepare',args);
  insert into erp_private.comms_blocks(blocker_id,blocked_id) values(3,2);
  if public.erp_notification_continuous_worker('confirm',args) is not null then raise exception 'blocked recipient leaked after preparation';end if;
  delete from erp_private.comms_blocks;
  update erp_private.notification_push_jobs set next_try=clock_timestamp()-interval '1 second' where id=previous_job;
  claim:=public.erp_notification_continuous_worker('claim',base);
  if claim->'lease' is not distinct from args->'lease' or claim->>'jobId' is distinct from previous_job::text then
    raise exception 'expired lease not recovered';
  end if;
  if public.erp_notification_continuous_worker('finish',args||'{"outcome":"suppressed"}') is not null then raise exception 'stale lease receipt';end if;
  args:=base||jsonb_build_object('jobId',claim->'jobId','lease',claim->'lease');
  update erp_private.notification_push_jobs set continuous_deadline=clock_timestamp() where id=previous_job;
  if public.erp_notification_continuous_worker('prepare',args) is not null then raise exception 'expired job prepared';end if;

  insert into erp_private.ptt_channels(id,name,kind,creator,owner_id,required) values(channel,'Synthetic Crew','group',3,3,true);
  perform erp_private.comms_track_profile(2);
  perform erp_private.comms_track_profile(3);
  insert into erp_private.ptt_memberships(channel_id,profile_id,scope_anchor)
  values(channel,2,erp_private.comms_scope_anchor(2)),(channel,3,erp_private.comms_scope_anchor(3));
  insert into erp_private.ptt_phones(profile_id,device_id,auth_session,epoch,availability,stopped,paused) values
    (2,installation,session,recipient_epoch,'available',false,false),
    (3,gen_random_uuid(),lpad('3',32,'0')::uuid,epoch,'available',false,false);
  registration:=jsonb_build_object('op','sos.send','args',jsonb_build_object('channelId',channel,'incidentId',incident,'epoch',epoch));
  permit:=(public.erp_comm_budget_command('reserve',jsonb_build_object('scope','communications','feature','sos',
    'operationId','sos:3:'||incident,'actorId','3','upperBoundMicros','0','liabilityEndsAt',null,
    'hostServiceId',service,'hostEnvironmentId',environment,'hostDeploymentId',deployment,
    'binding',jsonb_build_object('actorSessionId',lpad('3',32,'0')::uuid,'command',registration)))->>'permitId')::uuid;
  perform set_config('test.actor','3',true);
  if public.erp_sos_v1(registration||jsonb_build_object('_budgetPermitId',permit))->>'state' is distinct from 'recorded' then
    raise exception 'owner-authorized manual SOS publish';
  end if;
  insert into erp_comm_cost.pause(scope,feature,reason) values('communications','sos','fixture pause');
  if public.erp_sos_v1(registration||jsonb_build_object('op','sos.cancel'))->>'state' is distinct from 'cancelled' then
    raise exception 'origin cancellation when SOS paused';
  end if;
  select id into strict cancel_source from erp_private.ptt_sos_events where incident_id=incident and is_cancellation;
  select id into strict cancellation_event from erp_private.notification_inbox where source=cancel_source and profile_id=2;
  claim:=public.erp_notification_continuous_worker('claim',base);
  args:=base||jsonb_build_object('jobId',claim->'jobId','lease',claim->'lease');
  if (select j.event from erp_private.notification_push_jobs j where j.id=(claim->>'jobId')::uuid) is distinct from cancellation_event then
    raise exception 'old SOS original was prioritized over cancellation';
  end if;
  perform public.erp_notification_continuous_worker('prepare',args);
  payload:=public.erp_notification_continuous_worker('confirm',args);
  if payload->>'category' is distinct from 'sos' or payload->>'eventId' is distinct from cancellation_event::text
     or payload ?| array['label','location','body','channelId'] then raise exception 'incorrect SOS payload';end if;
  receipt:=public.erp_notification_continuous_control_read('resolve',cancellation_event,null,2,session,deployment,true);
  if receipt->>'action' is distinct from 'cancelled' or receipt?'location' then raise exception 'native SOS receipt';end if;
  begin perform public.erp_notification_continuous_control_read('resolve',cancellation_event,null,3,lpad('3',32,'0')::uuid,deployment,true);
    raise exception 'foreign SOS recipient disclosure';exception when no_data_found then null;end;
  begin perform public.erp_notification_continuous_control_read('resolve',cancellation_event,null,2,session,deployment,false);
    raise exception 'web SOS recipient disclosure';exception when no_data_found then null;end;
  insert into erp_comm_cost.pause(scope,feature,reason) values('communications','push','fixture pause');
  if public.erp_notification_continuous_worker('status',base) is not null then raise exception 'paused push admission';end if;
  if public.erp_notification_continuous_worker('finish',args||'{"outcome":"accepted"}') is distinct from 'true' then
    raise exception 'sent receipt lost across pause';
  end if;

  unregistration:=jsonb_build_object('installation',installation,'clientMutationId',gen_random_uuid());
  perform public.erp_notification_continuous_unregister(unregistration,3,lpad('3',32,'0')::uuid,deployment);
  if not exists(select from erp_private.notification_devices d where d.session_id=session) then raise exception 'foreign token revoked';end if;
  perform public.erp_notification_continuous_unregister(unregistration,2,session,deployment);
  if exists(select from erp_private.notification_devices d where d.session_id=session) then raise exception 'opt-out requires enabled push';end if;
  insert into erp_private.notification_devices(installation,profile_id,session_id,token) values(installation,2,session,token);
  perform public.erp_notification_continuous_unregister(unregistration,2,session,deployment);
  if not exists(select from erp_private.notification_devices d where d.session_id=session) then raise exception 'old retry removed new opt-in';end if;
end
$fixture$;
rollback;
