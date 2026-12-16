"""Exercise continuous delivery and cleanup on synthetic local PostgreSQL."""
import json
import subprocess
import uuid

from native_pg_fallback import NativeFixtureLock
from ptt_relay_native import run


def check(sql):
    def key():
        return str(uuid.uuid4())

    def session(actor):
        return str(uuid.UUID(int=actor))

    def denied(code, query):
        try:
            sql(query)
        except subprocess.CalledProcessError as error:
            assert f"{code}:" in error.stderr, error.stderr
            return
        raise AssertionError(f"Expected {code}")

    service, environment, deployment, successor, boot, next_boot, channel = (key() for _ in range(7))
    epochs = {actor: key() for actor in (2,3)}
    owner = session(1)
    request = lambda name, args: {"op": name, "args": args}

    def rpc(name, *args):
        return sql(f"set role service_role; select public.{name}({','.join(args)})")

    def user(actor, name, *args):
        return sql(f"set role authenticated; set test.actor='{actor}'; select public.{name}({','.join(args)})")

    def reserve(actor, feature, command, deploy=deployment):
        payload = {"feature": feature, "scope": "communications", "operationId": key(), "actorId": str(actor),
                   "upperBoundMicros": "0", "liabilityEndsAt": None, "hostServiceId": service,
                   "hostEnvironmentId": environment, "hostDeploymentId": deploy,
                   "binding": {"actorSessionId": session(actor), "command": command}}
        return json.loads(rpc("erp_comm_budget_command", "'reserve'", f"'{json.dumps(payload)}'"))

    def admitted(actor, feature, name, command, deploy=deployment):
        result = reserve(actor, feature, command, deploy)
        assert result["ok"], result
        return user(actor, name, f"'{json.dumps(command)}'", f"'{result['permitId']}'")

    def claim(poll, deploy=deployment, holder=boot):
        raw = rpc("erp_ptt_manual_recording_claim", f"'{deploy}'", f"'{holder}'", f"'{poll}'")
        return json.loads(raw) if raw else None

    def finish(poll, item=None, deploy=deployment, holder=boot, healthy=True):
        job, attempt = (f"'{item['objectId']}'", f"'{item['attemptId']}'") if item else ("null","null")
        return rpc("erp_ptt_manual_recording_finish", f"'{deploy}'", f"'{holder}'", f"'{poll}'",
                   job, attempt, str(healthy).lower())

    def capability(deploy=deployment, holder=boot):
        return rpc("erp_ptt_relay_capability_v1", f"'{deploy}'", f"'{holder}'") == "t"

    def source_command(actor, op, holder=boot, deploy=deployment, **args):
        return request("ptt.relay." + op, {"channelId": channel, "epoch": epochs[actor],
                                          "deploymentId": deploy, "bootId": holder, **args})

    def proof(op, grant, *, more=(), deploy=deployment, holder=boot):
        return rpc("erp_ptt_relay_" + op + "_v1", f"'{grant['grantId']}'", "2", f"'{session(2)}'",
                   f"'{deploy}'", f"'{holder}'", *more)

    def frame(actor, grant, *, deploy=deployment, holder=boot):
        return user(actor, "erp_ptt_relay_authorize_frame_v1", f"'{grant['grantId']}'",
                    f"'{deploy}'", f"'{holder}'", f"'{grant['frameAuthKey']}'")

    def recording(actor, op, lease, **args):
        return json.loads(admitted(actor, "ptt_replay", "erp_ptt_recording_v1",
            request("pttRecording." + op, {"channelId": channel, "epoch": epochs[actor],
                                           "recordingId": lease, **args})))

    def age_lease():
        sql("""update erp_private.ptt_manual_relay_runtime set
            claim_until=now()-interval '1 second',next_poll_at=now()-interval '1 second',
            healthy_until=now()-interval '1 second'""")

    assert not capability()
    assert claim(key()) is None
    denied("42501", f"set role authenticated; select public.erp_ptt_manual_recording_claim('{deployment}','{boot}','{key()}')")
    sql(f"""
      update erp_comm_cost.authority set owner_auth_id='{owner}',owner_binding_evidence='synthetic owner';
      insert into erp_private.comms_policy_versions(version,is_current,terms_text)
        values('fixture',true,'Synthetic continuous recording terms');
      insert into erp_private.comms_policy_acceptances(profile_id,version)
        select id,'fixture' from public.user_profiles;
    """)
    manual = sql(f"""select erp_comm_cost.activate_manual_authorization('{owner}','{service}','{environment}',
      array['ptt_live','ptt_replay','realtime']::erp_comm_cost.feature[],'synthetic standing decision')""")
    assert rpc("erp_comm_manual_deployment", f"'{service}'", f"'{environment}'", f"'{deployment}'") == "t"
    assert claim(key()) is None
    sql(f"""
        update erp_private.ptt_feature_gate set enabled=true;
        update erp_private.ptt_recording_gate set enabled=true;
        insert into erp_private.ptt_phones(profile_id,device_id,epoch,auth_session,availability,stopped,paused)
           values (2,gen_random_uuid(),'{epochs[2]}','{session(2)}','available',false,false),
                  (3,gen_random_uuid(),'{epochs[3]}','{session(3)}','available',false,false);
    """)
    # Use exactly the command shapes sent by the web settings and the same
    # authenticated, permit-bound enforcement as a native ERP client.
    def control(actor, operation, *, failure=None, **fields):
        command = request("ptt." + operation, fields)
        try:
            reply = admitted(actor, "realtime", "erp_ptt_v1", command)
        except subprocess.CalledProcessError as error:
            if failure and failure + ":" in error.stderr:
                return
            raise
        assert not failure, f"Expected {failure}"
        return json.loads(reply)

    status = control(1, "creatorStatus", profileId="2")
    assert status["enabled"] is False
    control(2, "creatorGrant", profileId="2", enabled=True, expectedRevision=status["revision"], failure="42501")
    control(1, "creatorGrant", profileId="2", enabled=True, expectedRevision=status["revision"])
    created = control(2, "channelCreate", name="Continuous relay", description="",
                      clientMutationId=channel, required=False, discoverable=False)
    assert created["id"] == channel and created["canManage"]
    assert control(3, "channels", mode="participant", limit=60)["items"] == []
    assert control(1, "channels", mode="review", limit=60)["items"][0]["canManage"]
    added = control(2, "manage", channelId=channel, expectedRevision=created["revision"], action="add", profileId="3")
    assert control(3, "channels", mode="participant", limit=60)["items"][0]["canManage"] is False
    control(3, "manage", channelId=channel, expectedRevision=added["revision"], action="archive", failure="PT404")
    control(2, "manage", channelId=channel, expectedRevision=created["revision"], action="archive", failure="PT409")
    archived = control(2, "manage", channelId=channel, expectedRevision=added["revision"], action="archive")
    assert archived["archived"] is True
    review = control(2, "reopenReview", channelId=channel)
    assert [m["profileId"] for m in review["items"]] == ["2", "3"]
    reopened = control(2, "manage", channelId=channel, expectedRevision=review["revision"],
                       action="reopen", reviewToken=review["reviewToken"])
    assert reopened["archived"] is False
    assert control(2, "members", channelId=channel)["revision"] == reopened["revision"]
    print("Radio administration passed creator grant, participant filtering, cross-scope add, stale and unauthorized edits, reviewed reopen")
    poll = key()
    assert claim(poll)["job"] is None
    assert not capability()
    assert claim(key()) is None
    assert finish(key()) == "f"
    assert finish(poll) == "t" and capability()
    assert finish(poll) == "f"
    assert rpc("erp_ptt_provider_v1", "'tick'", "'{}'") == '{"held": true}'
    for actor in epochs:
        control = json.loads(admitted(actor, "ptt_live", "erp_ptt_v1",
            request("ptt.join", {"channelId": channel, "epoch": epochs[actor]})))
        assert control["admission"] == "live", control

    speaker = json.loads(admitted(2, "ptt_live", "erp_ptt_relay_grant_v1",
        source_command(2, "press", pressId=key())))
    lease = speaker["leaseId"]
    assert speaker["granted"] and speaker["attemptLimit"] == 480
    assert frame(2, speaker) == "f"
    assert recording(2, "preflight", lease) == {"state": "ready"}
    assert frame(2, speaker) == "t" and proof("publish", speaker) == "t"
    listener = json.loads(admitted(3, "ptt_live", "erp_ptt_relay_grant_v1",
         source_command(3, "listen", leaseId=lease)))
    assert frame(3, listener) == "t"
    sql("delete from erp_private.comms_policy_acceptances where profile_id=3")
    assert frame(3, listener) == "f"
    sql("insert into erp_private.comms_policy_acceptances(profile_id,version) values(3,'fixture')")
    assert frame(3, listener) == "t"
    assert not capability(holder=next_boot)
    assert rpc("erp_comm_manual_deployment", f"'{service}'", f"'{environment}'", f"'{successor}'") == "t"
    assert claim(key(), successor, next_boot) is None

    release = request("ptt.release", {"leaseId": lease, "channelId": channel, "epoch": epochs[2]})
    assert json.loads(user(2, "erp_ptt_v1", f"'{json.dumps(release)}'"))["released"]
    digest = "a"*64
    assert proof("seal", speaker, more=("240", f"'{digest}'")) == "f"
    assert proof("seal", speaker, more=("1", f"'{digest}'")) == "t"
    assert proof("seal", speaker, more=("1", f"'{'b'*64}'")) == "f"
    assert recording(2, "prepare", lease)["state"] == "ready"
    retained = recording(2, "bind", lease)["objectId"]
    sql(f"""insert into storage.objects(bucket_id,name,metadata)
        values ('erp-ptt-recordings','{retained}.wav','{{"mimetype":"audio/wav","size":8044}}')""")
    assert recording(2, "finalize", lease, objectId=retained, durationMs=250, byteSize=8044, sha256=digest) == {"state": "sent"}
    view = json.loads(admitted(3, "ptt_replay", "erp_ptt_recording_v1",
        request("pttRecording.read", {"recordingId": lease, "mode": "participant"})))
    assert view["objectId"] == retained and view["sha256"] == digest

    unfinished = json.loads(admitted(2, "ptt_live", "erp_ptt_relay_grant_v1",
        source_command(2, "press", pressId=key())))
    pending_lease = unfinished["leaseId"]
    assert recording(2, "preflight", pending_lease) == {"state":"ready"}
    assert proof("publish", unfinished) == "t"
    release["args"]["leaseId"] = pending_lease
    assert json.loads(user(2, "erp_ptt_v1", f"'{json.dumps(release)}'"))["released"]
    assert proof("seal", unfinished, more=("1", f"'{digest}'")) == "t"
    staged = recording(2, "bind", pending_lease)["objectId"]
    sql(f"""insert into storage.objects(bucket_id,name,metadata)
        values ('erp-ptt-recordings','{staged}.wav','{{"mimetype":"audio/wav","size":8044}}')""")
    sql(f"""update erp_private.ptt_recording_uploads set expires_at=now()-interval '1 second',cleanup_after=now()-interval '1 second'
            where id='{staged}'""")
    sql(f"select erp_comm_cost.revoke_manual_authorization('{manual}')")
    assert not capability()
    assert reserve(2, "ptt_live", source_command(2, "press", pressId=key()))["reason"] == "manual_authorization_unavailable"
    age_lease()
    successor_poll = key()
    recovered = claim(successor_poll, successor, next_boot)["job"]
    assert recovered["objectId"] == staged
    assert finish(successor_poll,recovered,successor,next_boot) == "f"
    sql(f"delete from storage.objects where bucket_id='erp-ptt-recordings' and name='{staged}.wav'")
    assert finish(successor_poll,recovered,successor,next_boot) == "t"
    assert sql(f"select count(*) from erp_private.ptt_recording_uploads where id='{staged}'") == "0"
    assert sql(f"select count(*) from storage.objects where name='{retained}.wav'") == "1"
    assert sql("select count(*) from erp_comm_cost.approval") == "0"
    assert sql("select sum(units) from erp_comm_cost.manual_usage where operation='recording_bytes'") == "8044"
    print("Continuous Railway relay passed owner authorization, single worker, same-session frames, exact replay, and recovery after revocation")


if __name__ == "__main__":
    with NativeFixtureLock():
        try:
            run(check, ("erp_comm_manual_cost_authority", "erp_comm_manual_chat_operations", "erp_ptt_continuous_relay"))
        except subprocess.CalledProcessError as error:
            raise AssertionError(error.stderr) from error
