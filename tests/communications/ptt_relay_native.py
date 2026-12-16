"""Native PostgreSQL checks for the bounded Railway PTT transport."""
import base64
import concurrent.futures
import hashlib
import json
import os
import secrets
import socket
import subprocess
import tempfile
import uuid
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from chat_native import ROOT, pg
from ptt_worker_fixture import Worker


def run(protocol=None, extra_migrations=()):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    work = ROOT / "tmp"
    work.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ptt-relay-", dir=work) as directory:
        scratch = Path(directory)
        password = secrets.token_urlsafe(32)
        password_file = scratch / "password"
        password_file.write_text(password, encoding="ascii")
        db = scratch / "db"
        pg("initdb", "-D", db, "-U", "postgres", "-A", "scram-sha-256",
           "--pwfile", password_file, "-E", "UTF8", "--no-locale")
        password_file.unlink()
        pg("pg_ctl", "-D", db, "-l", scratch / "postgres.log",
           "-o", f"-h 127.0.0.1 -p {port}", "-w", "start")

        def sql(query):
            return pg("psql", "-X", "-qAt", "-h", "127.0.0.1", "-p", port, "-U", "postgres",
                      "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose",
                      input=query, env={**os.environ, "PGPASSWORD": password}).strip()

        try:
            sql((ROOT / "tests/communications/chat_fixture.sql").read_text())
            sql((ROOT / "tests/communications/notifications_fixture.sql").read_text())
            sql("drop table if exists erp_private.ptt_phones")
            migrations = ROOT / "supabase/migrations"
            for suffix in ("erp_communications_chat_v1", "erp_communication_budget_v1",
                           "erp_ptt_control_v1", "erp_ptt_recordings_v1", "erp_communications_policy_v1",
                           "erp_comm_pilot_baseline_retention", "erp_comm_pilot_worker_recovery", "erp_comm_pilot_host_window",
                           "erp_comm_pilot_baseline_collector", "erp_chat_upload_retry_status",
                           "erp_comm_chat_response_envelope", "erp_comm_host_permit_admission_recheck",
                           "erp_comm_interactive_chat_refresh", "erp_ptt_railway_relay_v1",
                           "erp_ptt_relay_recording_worker", *extra_migrations):
                migration = next(migrations.glob(f"*_{suffix}.sql"))
                sql(migration.read_text(encoding="utf-8-sig"))

            deployment, boot = uuid.uuid4(), uuid.uuid4()
            assert sql(f"set role service_role;select public.erp_ptt_relay_capability_v1('{deployment}','{boot}')") == "f"
            assert sql("select count(*) from erp_private.ptt_relay_recording_worker") == "0"
            (protocol or check_protocol)(sql)
        finally:
            pg("pg_ctl", "-D", db, "-m", "immediate", "-w", "stop")



def check_protocol(sql):
    def key():
        return str(uuid.uuid4())

    deployment, boot, wrong_boot, funding, approval, channel, other_channel = (key() for _ in range(7))
    epochs = {actor: key() for actor in (1, 2, 3, 4)}
    owner = str(uuid.UUID(int=1))
    worker = Worker(sql)
    digest = "a" * 64

    def denied(code, query):
        try:
            sql(query)
        except subprocess.CalledProcessError as error:
            assert f"{code}:" in error.stderr, error.stderr
            return
        raise AssertionError(f"Expected {code}")

    def as_user(actor, query):
        return sql(f"set role authenticated; set test.actor='{actor}'; {query}")

    def control(actor, op, **args):
        command = json.dumps({"op": f"ptt.{op}", "args": args})
        permit = reserve(actor, command, frames=None) if op in {"status", "join", "monitorLive", "press"} else None
        return json.loads(as_user(actor, f"select public.erp_ptt_v1('{command}',{param(permit)})"))

    def param(value):
        return "null" if value is None else f"'{value}'"

    def ready(deploy=deployment, current_boot=boot):
        return sql(f"set role service_role;select public.erp_ptt_relay_capability_v1('{deploy}','{current_boot}')") == "t"

    def reserve(actor, command, frames=8, episodes=4, egress_bytes=None):
        op = json.loads(command)["op"]
        if op in {"ptt.press", "ptt.relay.press"}:
            permit = worker.press_permit(actor, command, episodes)
        else:
            permit = worker.effect_permit(actor, "ptt_live", command, "ptt_monitor_rows" if op == "ptt.monitorLive" else None)
        meter_rows = f",('funded_ptt_relay_frame_attempts',{frames},5)" if frames is not None else ""
        network = egress_bytes if egress_bytes is not None else (frames or 1) * 8100
        sql(f"""
          update erp_comm_cost.proof set approval_id='{approval}',max_meter_age=interval '3 hours',
            valid_until=(select admission_ends_at from erp_comm_cost.host_window),
            operational_stop_by=(select admission_ends_at from erp_comm_cost.host_window)
          where operation_id='{permit}';
          update erp_comm_cost.reservation set reserved_micros=10,approval_id='{approval}',host_deployment_id='{deployment}',
            expires_at=(select admission_ends_at from erp_comm_cost.host_window) where permit_id='{permit}';
          insert into erp_comm_cost.host_proof_link values('{permit}','{funding}');
          insert into erp_comm_cost.meter
          select '{permit}',c.dimension,case c.unit when 'prepaid_host_operation_slots' then 'prepaid-host:{funding}' else 'synthetic priced finite probe' end,
           true,clock_timestamp(),(select admission_ends_at from erp_comm_cost.host_window),(select admission_ends_at from erp_comm_cost.host_window),
           m.micros,c.id,m.units
          from (values ('prepaid_host_operation_slots',1,0),('network_egress_bytes',{network},5){meter_rows}) m(unit,units,micros)
          join erp_comm_cost.capacity c on c.unit=m.unit;
          insert into erp_comm_cost.unit_hold select '{permit}',m.capacity_id,m.upper_units from erp_comm_cost.meter m
            where m.operation_id='{permit}' and m.dimension='railway';
        """)
        return permit

    def command(actor, op, host=deployment, current_boot=boot, target_channel=channel, **args):
        return json.dumps({"op": f"ptt.relay.{op}", "args": {
            "channelId": target_channel, "epoch": epochs[actor], "deploymentId": host, "bootId": current_boot, **args
        }})

    def grant(actor, payload, **allocation):
        permit = reserve(actor, payload, **allocation)
        return f"set role authenticated; set test.actor='{actor}';select public.erp_ptt_relay_grant_v1('{payload}','{permit}')"

    def media(op, grant_id, actor=2, login=None, deploy=deployment, current_boot=boot, frames=None, role="service_role", sha=digest):
        session = login or str(uuid.UUID(int=actor))
        count = "" if frames is None else f",{frames},'{sha}'"
        return f"set role {role};select public.erp_ptt_relay_{op}_v1('{grant_id}',{actor},'{session}','{deploy}','{current_boot}'{count})"


    def reserve_in_budget(payload):
        source_id = reserve(2, payload)
        template = "ptt-relay-press-fixture"
        sql(f"""
          insert into erp_comm_cost.proof
          select '{template}',scope,'template',feature,liability_ends_at,operational_stop_by,valid_until,max_meter_age,
            retained_at_zero_cost_evidence,shutdown_evidence,headroom_micros,approval_id
          from erp_comm_cost.proof where operation_id='{source_id}';
          insert into erp_comm_cost.meter
          select '{template}',dimension,evidence_id,complete,observed_at,valid_until,covered_until,
            upper_micros,capacity_id,upper_units from erp_comm_cost.meter where operation_id='{source_id}';
          insert into erp_comm_cost.meter
          select '{template}','database','synthetic positively funded ledger bytes',true,now(),
           (select admission_ends_at from erp_comm_cost.host_window),
           (select admission_ends_at from erp_comm_cost.host_window),1,id,1000000
          from erp_comm_cost.capacity where billing_account='synthetic relay fixture' and unit='permanent_ledger_bytes';
          insert into erp_comm_cost.host_proof_link values('{template}','{funding}');
          insert into erp_comm_cost.ptt_receipt_limit
          select '{template}',base_bytes,bytes_per_episode,retention_and_fanout_evidence
          from erp_comm_cost.ptt_receipt_limit where operation_id='{source_id}';
          insert into erp_comm_cost.command_envelope values('communications','ptt_live','ptt.relay.press','{template}',true);
        """)
        request = {"feature": "ptt_live", "scope": "communications", "operationId": key(),
            "actorId": "2", "upperBoundMicros": "0", "liabilityEndsAt": None,
            "hostDeploymentId": deployment, "binding": {
                "actorSessionId": str(uuid.UUID(int=2)), "command": json.loads(payload)}}
        answer = json.loads(sql(f"set role service_role;select public.erp_comm_budget_command('reserve','{json.dumps(request)}')"))
        assert answer["ok"], answer
        actual_permit = answer["permitId"]
        assert sql(f"select count(*) from erp_comm_cost.ptt_receipt_limit where operation_id='{request['operationId']}'") == "1"
        assert sql(f"select erp_private.ptt_relay_attempt_limit('{actual_permit}')") == "8"
        for bad_op in ("ptt.signal", "ptt.press", "ptt.broadcast"):
            request["operationId"] = key()
            request["binding"]["command"]["op"] = bad_op
            denial = json.loads(sql(f"set role service_role;select public.erp_comm_budget_command('reserve','{json.dumps(request)}')"))
            assert denial["reason"] == "command_profile_unavailable", denial
        return actual_permit



    relay_worker = key()
    relay_boots = [key() for _ in range(4)]
    worker_evidence = "sha256:" + "a" * 64 + "/ptt-recording-only"

    def worker_rpc(op, *, chosen=None, host=deployment, recording_only=True, **fields):
        args = {"worker": relay_worker, "boot": chosen or relay_boots[0], "deploymentId": host,
                "recordingOnly": recording_only, **fields}
        return json.loads(sql(f"set role service_role;select public.erp_ptt_provider_v1('{op}','{json.dumps(args)}')"))

    def prepare_recording_worker():
        until = sql("select date_trunc('second',ends_at)-interval '3 seconds' from erp_comm_cost.host_window")
        end_epoch = int(sql(f"select extract(epoch from '{until}'::timestamptz)::bigint"))
        actions, polls, proof = 12000, 2000, "relay-recording-worker-fixture"
        command = {"op": "budget.fundControl", "kind": "ptt_worker_poll", "subject": relay_worker,
                   "maxActions": actions, "endEpoch": end_epoch}
        sql(f"""
          insert into erp_comm_cost.capacity(billing_account,dimension,unit,valid_from,valid_until,available_units,enabled)
          select 'relay recording control',d,u,now()-interval '1 hour',now()+interval '3 hours',v,true from (values
           ('railway','funded_ptt_recording_cleanup_polls',12000::numeric),
           ('database','funded_ptt_recording_cleanup_polls',12000::numeric),
           ('storage','funded_ptt_recording_cleanup_storage_calls',24000::numeric),
           ('database','funded_ptt_worker_poll_actions',12000::numeric),
           ('railway','funded_worker_registration_probes',4::numeric),
           ('database','funded_worker_registration_probes',4::numeric),
           ('railway','funded_worker_delivery_lookups',16::numeric),
           ('database','funded_worker_delivery_lookups',16::numeric),
           ('database','permanent_ledger_bytes',500000000::numeric)) m(d,u,v);
          insert into erp_comm_cost.proof values('{proof}','communications','1','ptt_live',null,'{until}','{until}',
            interval '3 hours','synthetic recording-only control retention','synthetic finite stop',0,'{approval}');
          insert into erp_comm_cost.host_proof_link values('{proof}','{funding}');
          insert into erp_comm_cost.meter
          select '{proof}',c.dimension,'synthetic measured actions',true,now(),'{until}','{until}',0,id,c.available_units
          from erp_comm_cost.capacity c where billing_account='relay recording control';
          insert into erp_comm_cost.meter
          select '{proof}',c.dimension,case c.unit when 'prepaid_host_operation_slots' then 'prepaid-host:{funding}' else 'synthetic priced egress' end,
            true,now(),'{until}','{until}',case c.unit when 'prepaid_host_operation_slots' then 0 else 10 end,id,
            case c.unit when 'prepaid_host_operation_slots' then 1 else 10000000 end
          from erp_comm_cost.capacity c where c.billing_account='synthetic relay fixture'
            and c.unit in ('prepaid_host_operation_slots','network_egress_bytes');
        """)
        request = {"feature": "ptt_live", "scope": "communications", "operationId": proof,
                   "actorId": "1", "upperBoundMicros": "0", "hostDeploymentId": deployment,
                   "liabilityEndsAt": None, "binding": {"actorSessionId": owner, "command": command}}
        # The worker funding is valid while the relay-mode and worker rows are held.
        assert sql("select count(*) from erp_private.ptt_relay_recording_worker") == "0"
        reply = json.loads(sql(f"set role service_role;select public.erp_comm_budget_command('reserve','{json.dumps(request)}')"))
        assert reply["ok"], reply
        pool = reply["permitId"]
        sql(f"""
          insert into erp_comm_cost.control_pool(permit_id,kind,subject,max_actions,valid_until,continuing_zero_evidence,poll_seconds,enabled)
            values('{pool}','ptt_worker_poll','{relay_worker}',{actions},'{until}','synthetic prepaid control',5,true);
          update erp_comm_cost.ptt_worker_fleet set max_instances=1,max_boots=4,valid_until='{until}';
          insert into erp_comm_cost.worker_probe_plan values('{pool}',1,3,1,'{until}','{worker_evidence}',
            'synthetic bounded starts',3,'synthetic bounded restart');
          insert into erp_comm_cost.worker_lookup_plan(pool,max_lookups,valid_until,evidence_id)
            values('{pool}',16,'{until}','{worker_evidence}');
          insert into erp_comm_cost.worker_launch_ticket(boot,pool,deployment_id,not_before,register_by,until_at,poll_limit)
          select b,'{pool}','{deployment}',date_trunc('second',clock_timestamp())-interval '1 minute',
           '{until}'::timestamptz-interval '1 second','{until}',{polls}
          from unnest(array[{','.join(f"'{b}'::uuid" for b in relay_boots)}]) b;
        """)
        signing_key = Ed25519PrivateKey.generate()
        for selected in relay_boots:
            raw = sql(f"select erp_comm_cost.take_supervised_worker_delivery('{selected}',gen_random_uuid())").encode()
            assert raw
            token = ".".join(base64.urlsafe_b64encode(part).rstrip(b"=").decode() for part in (raw, signing_key.sign(raw)))
            sql(f"insert into erp_comm_cost.worker_signed_delivery(boot,token,receipt_sha256) values('{selected}','{token}','{hashlib.sha256(raw).hexdigest()}')")
        sql(f"""
          insert into erp_private.ptt_relay_recording_worker(worker_id,pool_permit,funding_permit,valid_until,review_evidence)
            values('{relay_worker}','{pool}','{funding}','{until}','{worker_evidence}')
        """)
        return until, polls, pool

    def cleanup_request(poll, done=None, attempt=None):
        return sql(f"set role service_role;select public.erp_ptt_recording_cleanup_v1({param(done)},{param(poll)},{param(attempt)},true)")

    def deliver(chosen):
        return sql(f"set role service_role;select public.erp_comm_worker_boot_delivery('ptt','{relay_worker}','{deployment}','{chosen}')")

    def tick_once(pool, chosen=None):
        sql(f"update erp_comm_cost.control_pool set last_poll=clock_timestamp()-interval '6 seconds' where permit_id='{pool}'")
        pulse = key()
        assert worker_rpc("tick", chosen=chosen, poll=pulse)["job"] is None
        return pulse

    def healthy_cycle(pool, chosen=None):
        pulse = tick_once(pool, chosen)
        assert worker_rpc("finishTick", chosen=chosen, poll=pulse, healthy=True) == {"ok": False, "healthy": False}
        assert cleanup_request(pulse) == ""
        denied("PT503", f"set role service_role;select public.erp_ptt_recording_cleanup_v1(null,'{pulse}')")
        assert worker_rpc("finishTick", chosen=chosen, poll=pulse, healthy=True) == {"ok": True, "healthy": True}
        assert worker_rpc("finishTick", chosen=chosen, poll=pulse, healthy=True) == {"ok": False, "healthy": False}
        return pulse


    def recording(actor, op, lease, **arguments):
        payload = json.dumps({"op": f"pttRecording.{op}", "args": {
            "channelId": channel, "epoch": epochs[actor], "recordingId": lease, **arguments
        }})
        permit = sql(f"select public.fixture_chat_permit({actor},'ptt_replay','{payload}')")
        if op in ("preflight", "bind"):
            sql(f"""
              insert into erp_comm_cost.cleanup_limit values('{permit}','discard_partial_upload',1,3);
              update erp_comm_cost.proof set retained_at_zero_cost_evidence='Synthetic private retained audio', operational_stop_by=now()+interval '45 minutes'
              where operation_id='{permit}';
            """)
        if op == "bind":
            sql(f"""
              update erp_comm_cost.proof set approval_id='{approval}',valid_until=now()+interval '48 minutes'
                where operation_id='{permit}';
              update erp_comm_cost.reservation set approval_id='{approval}',host_deployment_id='{deployment}',reserved_micros=10
                where permit_id='{permit}';
              insert into erp_comm_cost.host_proof_link values('{permit}','{funding}');
              insert into erp_comm_cost.meter
               select '{permit}',dimension,case unit when 'prepaid_host_operation_slots' then 'prepaid-host:{funding}' else 'prepaid storage transfer egress' end,
                true,now(),now()+interval '48 minutes',now()+interval '48 minutes',case unit when 'prepaid_host_operation_slots' then 0 else 10 end,id,1
               from erp_comm_cost.capacity where billing_account='synthetic relay fixture' and unit in ('prepaid_host_operation_slots','network_egress_bytes');
              insert into erp_comm_cost.unit_hold select '{permit}',capacity_id,upper_units from erp_comm_cost.meter where operation_id='{permit}';
            """)
        return f"set role authenticated;set test.actor='{actor}';select public.erp_ptt_recording_v1('{payload}','{permit}')"

    assert not ready()
    denied("42501", f"set role authenticated;select public.erp_ptt_relay_capability_v1('{deployment}','{boot}')")
    denied("42501", "set role service_role;select public.erp_ptt_relay_grant_v1('{}',null)")
    sql(f"""
      create or replace function auth.jwt() returns jsonb language sql stable as $jwt$
        select jsonb_build_object('session_id',auth.uid(),'amr',jsonb_build_array(
        jsonb_build_object('method','password','timestamp',floor(extract(epoch from now()))))) $jwt$;
      update erp_comm_cost.authority set owner_auth_id='{owner}',owner_binding_evidence='synthetic owner';
      insert into erp_private.comms_policy_versions(version,is_current,terms_text)
        values('fixture',true,'Synthetic recording terms');
      insert into erp_private.comms_policy_acceptances(profile_id,version)
        select id,'fixture' from public.user_profiles;
      update erp_private.ptt_feature_gate set enabled=true;
      update erp_private.ptt_recording_gate set enabled=true;
    """)
    owner_decision = json.dumps({"scope": "communications", "clientMutationId": approval, "currency": "USD",
        "maxMicros": "5000000", "endsAt": "2026-11-30T19:59:00Z",
        "features": ["chat", "realtime", "media_upload", "media_download", "export", "push", "ptt_live", "ptt_replay", "sos"]})
    as_user(1, f"select public.erp_comm_budget_operator('1','{owner}','budget.approve','{owner_decision}')")
    sql(f"""
      insert into erp_comm_cost.capacity(billing_account,dimension,unit,valid_from,valid_until,available_units,enabled)
      select 'synthetic relay fixture','railway',u,now()-interval '1 hour',now()+interval '3 hours',v,true
      from (values ('funded_host_wall_seconds',7200::numeric),('funded_host_cpu_seconds',172800::numeric),
              ('funded_host_ram_byte_seconds',172800000000000::numeric),('prepaid_host_operation_slots',256::numeric),
              ('network_egress_bytes',100000000::numeric),('funded_ptt_relay_frame_attempts',10000::numeric)) m(u,v);
      insert into erp_comm_cost.proof values('synthetic-railway-host','communications','pilot-commissioner','chat',null,
        now()+interval '2 hours',now()+interval '2 hours',interval '5 minutes','synthetic legacy retention','synthetic host',0,'{approval}');
      insert into erp_comm_cost.reservation(operation_id,permit_id,scope,actor_id,feature,approval_id,liability_ends_at,
        floor_micros,reserved_micros,issued_at,expires_at)
      values('synthetic-railway-host','{funding}','communications','pilot-commissioner','chat','{approval}',null,
        2400000,2400000,now(),now()+interval '4 minutes');
      insert into erp_comm_cost.meter
        select 'synthetic-railway-host',dimension,'synthetic host funding',true,now(),now()+interval '2 hours',now()+interval '2 hours',
          case when unit='funded_host_wall_seconds' then 2400000 else 0 end,id,available_units
        from erp_comm_cost.capacity where unit like 'funded_host_%';
      insert into erp_comm_cost.unit_hold
        select '{funding}',id,available_units from erp_comm_cost.capacity where unit like 'funded_host_%';
      insert into erp_comm_cost.host_window(funding_permit,approval_id,deployment_id,starts_at,admission_ends_at,
        ends_at,cpu_count,memory_bytes,max_operations,host_evidence,enabled)
      select '{funding}','{approval}','{deployment}',p.valid_until-interval '2 hours',p.valid_until-interval '1 hour',
       p.valid_until,24,24000000000,256,'synthetic bounded host',true
      from erp_comm_cost.proof p where operation_id='synthetic-railway-host';
    """)
    assert not ready()
    sql(f"insert into erp_private.ptt_relay_window(funding_permit,enabled,review_evidence) values('{funding}',true,'synthetic reviewed single process')")
    assert not ready(deploy=key())
    assert ready() and ready() and not ready(current_boot=wrong_boot)
    denied("22023", "update erp_private.ptt_relay_window set boot_id=gen_random_uuid()")
    denied("22023", "delete from erp_private.ptt_relay_window")
    denied("42501", "set role service_role;update erp_private.ptt_relay_window set enabled=false")
    denied("PT503", "set role service_role;select public.erp_ptt_provider_v1('begin','{}')")

    sql(f"""
      insert into erp_private.ptt_channels(id,name,creator,kind)
        values('{channel}','ERP Relay',2,'group'),('{other_channel}','Other',2,'group');
      insert into erp_private.ptt_memberships(channel_id,profile_id)
        values('{channel}',2),('{channel}',3),('{other_channel}',2),('{other_channel}',4);
      insert into erp_private.ptt_phones(profile_id,device_id,epoch,auth_session,availability,stopped,paused)
      values {','.join(f"({p},gen_random_uuid(),'{e}',lpad('{p}',32,'0')::uuid,'available',false,false)" for p,e in epochs.items())};
    """)
    worker.seed_memberships()
    for actor, target in ((2, channel), (3, channel), (2, other_channel), (4, other_channel)):
        assert control(actor, "join", channelId=target, epoch=epochs[actor])["admission"] == "live"

    worker.fund()
    sql("""insert into erp_comm_cost.capacity(billing_account,dimension,unit,valid_from,valid_until,available_units,enabled)
      values('synthetic relay fixture','database','permanent_ledger_bytes',now()-interval '1 hour',now()+interval '3 hours',1000000000,true)""")
    denied("42501", grant(1, command(1, "press", pressId=key())))
    denied("PT503", grant(2, command(2, "press", current_boot=wrong_boot, pressId=key())))
    denied("PT503", grant(2, command(2, "press", pressId=key()), frames=481))
    denied("PT503", grant(2, command(2, "press", pressId=key()), egress_bytes=7999 * 8))
    denied("PT503", grant(2, command(2, "press", pressId=key()), episodes=0))
    press = command(2, "press", pressId=key())
    actual_permit = reserve_in_budget(press)
    auth_press = f"select public.erp_ptt_relay_grant_v1('{press}','{actual_permit}')"
    first = json.loads(as_user(2, auth_press))
    denied("PT503", f"set role authenticated;set test.actor='2'; {auth_press}")
    assert first["granted"] and first["attemptLimit"] == 8 and first["membershipEpisode"].isdecimal()
    assert first["expiresAt"] < first["admissionEndsAt"]
    assert json.loads(sql(grant(2, press))) == first
    lease, grant_id = first["leaseId"], first["grantId"]
    assert sql(f"select count(*) from erp_private.ptt_recording_receipts where lease_id='{lease}'") == "1"
    waiting = grant(3, command(3, "press", pressId=key()))
    assert json.loads(sql(waiting)) == {"granted": False, "reason": "busy"}
    assert json.loads(sql(grant(2, command(2, "press", target_channel=other_channel, pressId=key())))) == {
        "granted": False, "reason": "busy"
    }
    listener = command(3, "listen", leaseId=lease)
    assert json.loads(sql(grant(3, listener))) == {"granted": False, "reason": "ended"}
    denied("42501", grant(4, command(4, "listen", leaseId=lease)))
    assert sql(media("check", grant_id)) == "f" and sql(media("publish", grant_id)) == "f"
    denied("PT503", recording(2, "preflight", lease))
    until, polls, pool = prepare_recording_worker()
    assert worker_rpc("startWorker", until=until, maxPolls=polls) == {"held": True}
    assert deliver(relay_boots[0])
    assert worker_rpc("startWorker", recording_only=False, until=until, maxPolls=polls) == {"held": True}
    assert worker_rpc("startWorker", host=key(), until=until, maxPolls=polls) == {"held": True}
    assert worker_rpc("startWorker", until=until, maxPolls=polls)["cadenceSeconds"] == 5
    assert worker_rpc("tick", recording_only=False, poll=key()) == {"held": True}
    assert worker_rpc("begin") == {"held": True}
    assert worker_rpc("closed") == {"held": True}
    assert deliver(relay_boots[1]).startswith("hold:")
    healthy_cycle(pool)
    assert json.loads(sql(recording(2, "preflight", lease)))["state"] == "ready"
    assert sql(media("check", grant_id, login=key())) == "f"
    assert sql(media("check", grant_id, actor=3)) == "f"
    assert sql(media("check", grant_id, current_boot=wrong_boot)) == "f"
    denied("42501", media("check", grant_id, role="authenticated"))
    assert sql(media("check", grant_id)) == "t"
    authorized_frame = f"select public.erp_ptt_relay_authorize_frame_v1('{grant_id}','{deployment}','{boot}','{first['frameAuthKey']}')"
    assert as_user(2, authorized_frame) == "t"
    denied("42501", f"set role authenticated;set test.actor='3'; {authorized_frame}")
    wrong_key = authorized_frame.replace(first["frameAuthKey"], key())
    denied("42501", f"set role authenticated;set test.actor='2'; {wrong_key}")
    assert sql(media("publish", grant_id)) == "t"
    assert sql(media("publish", grant_id)) == "t"
    assert control(3, "status", channelId=channel, epoch=epochs[3])["floor"]["mediaReady"]
    receive = json.loads(sql(grant(3, listener)))
    assert receive["granted"] and sql(media("check", receive["grantId"], actor=3)) == "t"
    assert sql(media("publish", receive["grantId"], actor=3)) == "f"
    assert sql("begin;update erp_private.ptt_phones set paused=true where profile_id=3;" +
               media("check", receive["grantId"], actor=3) + ";rollback") == "f"
    assert sql("begin;update erp_private.ptt_memberships set left_at=clock_timestamp() where profile_id=3;" +
               media("check", receive["grantId"], actor=3) + ";rollback") == "f"
    assert sql("begin;update erp_private.ptt_channels set archived=true where name='ERP Relay';" +
               media("check", receive["grantId"], actor=3) + ";rollback") == "f"
    assert sql("begin;update erp_comm_cost.approval set revoked_at=clock_timestamp();" +
               media("check", receive["grantId"], actor=3) + ";rollback") == "f"
    assert sql("begin;update erp_private.ptt_relay_window set enabled=false;" +
               media("check", receive["grantId"], actor=3) + ";rollback") == "f"
    assert sql(media("seal", grant_id, frames=1)) == "f"
    assert control(2, "release", channelId=channel, epoch=epochs[2], leaseId=lease)["released"]
    assert sql(media("check", grant_id)) == "f" and sql(media("check", receive["grantId"], actor=3)) == "f"
    denied("PT409", recording(2, "prepare", lease))
    assert sql(media("seal", grant_id, frames=1)) == "t"
    assert sql(media("seal", grant_id, frames=2)) == "f"
    assert json.loads(sql(recording(2, "prepare", lease)))["state"] == "ready"
    assert sql(f"select erp_private.ptt_relay_recording_matches('{lease}',250,8044,'{digest}')") == "t"
    assert sql(f"select erp_private.ptt_relay_recording_matches('{lease}',500,16044,'{digest}')") == "f"
    assert sql(media("seal", grant_id, frames=1, sha="b" * 64)) == "f"
    assert sql(f"select erp_private.ptt_relay_recording_matches('{lease}',250,8044,repeat('b',64))") == "f"

    healthy_cycle(pool)
    stage = json.loads(sql(recording(2, "bind", lease)))["objectId"]
    sql(f"""insert into storage.objects(bucket_id,name,metadata)
      values('erp-ptt-recordings','{stage}.wav','{{"mimetype":"audio/wav","size":8044}}')""")
    denied("PT409", recording(2, "finalize", lease, objectId=stage, durationMs=250, byteSize=8044, sha256="b" * 64))
    stored = json.loads(sql(recording(2, "finalize", lease, objectId=stage, durationMs=250, byteSize=8044, sha256=digest)))
    assert stored["state"] == "sent"


    # The actual PTT endpoint table can be exclusively locked by an unrelated
    # transaction. A recording-only cycle must continue without touching it.
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
        lock = executor.submit(sql, "begin;lock table erp_private.ptt_endpoints in access exclusive mode;select pg_sleep(8);commit")
        for _ in range(8):
            locked = sql("""select exists(select from pg_locks where relation='erp_private.ptt_endpoints'::regclass
                and mode='AccessExclusiveLock' and granted)""")
            if locked == "t":
                break
        assert locked == "t"
        clean = tick_once(pool)
        assert cleanup_request(clean) == ""
        assert worker_rpc("finishTick", poll=clean, healthy=True) == {"ok": True, "healthy": True}
        assert not lock.done(), "Recording-only cycle waited for the SFU endpoints table"
        lock.result()

    healthy_cycle(pool)
    pending = json.loads(sql(grant(2, command(2, "press", pressId=key()))))
    pending_lease, pending_grant = pending["leaseId"], pending["grantId"]
    assert json.loads(sql(recording(2, "preflight", pending_lease)))["state"] == "ready"
    assert sql(media("publish", pending_grant)) == "t"
    assert control(2, "release", channelId=channel, epoch=epochs[2], leaseId=pending_lease)["released"]
    assert sql(media("seal", pending_grant, frames=1, sha=digest)) == "t"
    pending_stage = json.loads(sql(recording(2, "bind", pending_lease)))["objectId"]
    sql(f"""update erp_private.ptt_recording_uploads set expires_at=clock_timestamp()-interval '1 second',
       cleanup_after=clock_timestamp()-interval '1 second' where id='{pending_stage}'""")

    second = [grant(actor, command(actor, "press", pressId=key())) for actor in (2, 3)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
        answers = list(executor.map(lambda query: json.loads(sql(query)), second))
    assert sum(answer["granted"] for answer in answers) == 1
    assert sql("select count(*) from erp_private.ptt_leases where ended_at is null") == "1"
    assert sql("select count(*) from erp_private.ptt_relay_window_active(interval '1 hour')") == "0"
    sql("update erp_private.ptt_relay_window set enabled=false")
    assert not ready()
    denied("PT503", "set role service_role;select public.erp_ptt_provider_v1('begin','{}')")

    # Simulate an expired crashed boot and a review-approved signed standby.
    # The owner stops new media, but that paid recording tombstone can finish.
    sql(f"""update erp_comm_cost.ptt_worker_boot set lease_until=clock_timestamp()-interval '1 second' where boot='{relay_boots[0]}';
      update erp_comm_cost.approval set revoked_at=clock_timestamp() where id='{approval}';""")
    assert worker_rpc("tick", poll=key()) == {"held": True}
    assert deliver(relay_boots[1])
    assert worker_rpc("startWorker", chosen=relay_boots[1], until=until, maxPolls=polls)["cadenceSeconds"] == 5
    recovered = tick_once(pool, relay_boots[1])
    candidate = json.loads(cleanup_request(recovered))
    assert candidate["objectId"] == pending_stage
    assert candidate["absent"]
    attempt = candidate["attemptId"]
    authorization = json.dumps({"permitId": candidate["permitId"], "resourceId": pending_stage,
        "endpoint": "discard_partial_upload", "attemptId": attempt})
    spent = json.loads(sql(f"select erp_comm_cost.cleanup('authorize_cleanup','{authorization}')"))
    assert spent["ok"] and spent["newAttempt"]
    assert json.loads(cleanup_request(key(), pending_stage, attempt)) == {"confirmed": False}
    assert json.loads(cleanup_request(recovered, pending_stage, attempt)) == {"confirmed": True}
    assert worker_rpc("finishTick", chosen=relay_boots[1], poll=recovered, healthy=True) == {"ok": True, "healthy": True}
    assert sql(f"select count(*) from erp_private.ptt_recording_uploads where id='{pending_stage}'") == "0"
    sql(f"update erp_comm_cost.ptt_worker_boot set until_at=clock_timestamp()-interval '1 second' where boot='{relay_boots[1]}'")
    assert worker_rpc("tick", chosen=relay_boots[1], poll=key()) == {"held": True}

    print("Relay native PostgreSQL passed funding, scope, concurrency, canonical replay, no-SFU worker, signed recovery and paid cleanup after stop")


if __name__ == "__main__":
    try:
        run()
    except subprocess.CalledProcessError as exc:
        raise AssertionError(exc.stderr) from exc
