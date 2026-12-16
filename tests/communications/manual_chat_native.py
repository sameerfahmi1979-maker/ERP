"""Exercise the manual chat lanes on disposable PostgreSQL with exact migrations."""

import json
import uuid

from chat_refresh_native import MIGRATIONS, ROOT, jsonsql
from native_pg_fallback import NativePgDockerShim


PREDECESSORS = (
    "erp_communications_chat_v1",
    "erp_communication_budget_v1",
    "erp_ptt_control_v1",
    "erp_ptt_recordings_v1",
    "erp_communications_notifications_v1",
    "erp_ptt_sos_v1",
    "erp_communications_policy_v1",
    "erp_comm_pilot_baseline_retention",
    "erp_comm_pilot_worker_recovery",
    "erp_comm_pilot_host_window",
    "erp_comm_pilot_baseline_collector",
    "erp_comm_object_storage_baseline",
    "erp_comm_pilot_upload_window",
    "erp_comm_signed_notification_ticks",
    "erp_chat_upload_retry_status",
    "erp_comm_chat_response_envelope",
    "erp_comm_notification_rpc_timeout",
    "erp_comm_host_permit_admission_recheck",
    "erp_comm_finite_notification_activation",
    "erp_communications_internal_terms_v1",
    "erp_comm_interactive_chat_refresh",
    "erp_ptt_railway_relay_v1",
    "erp_comm_owner_notification_device",
    "erp_ptt_relay_recording_worker",
    "erp_comm_manual_cost_authority",
    "erp_comm_manual_chat_operations",
)


def key():
    return str(uuid.uuid4())


def session(actor):
    return str(uuid.UUID(int=actor))


def main():
    fixture = "erp-manual-chat-" + uuid.uuid4().hex[:12]
    with NativePgDockerShim(label="manual-chat") as lab:
        lab.run(["docker", "run", "--name", fixture], check=True)

        def sql(statement, expected_error=None):
            result = lab.run([
                "docker", "exec", "-i", fixture, "psql", "-XqAt", "-U", "postgres", "-d", "postgres",
                "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose",
            ], input=statement, text=True, capture_output=True)
            if expected_error:
                assert result.returncode and expected_error + ":" in result.stderr, result.stderr
                return None
            if result.returncode:
                raise RuntimeError(result.stderr)
            return result.stdout.strip()

        for fixture_name in ("chat_fixture", "notifications_fixture"):
            sql((ROOT / "tests/communications" / (fixture_name + ".sql")).read_text(encoding="utf-8"))
        sql("DROP TABLE erp_private.ptt_phones")
        for suffix in PREDECESSORS:
            sql(next(MIGRATIONS.glob("*_" + suffix + ".sql")).read_text(encoding="utf-8-sig"))
        exercise(sql)


def exercise(sql):
    service, environment, deployment, standby = (key() for _ in range(4))
    owner = session(1)

    def as_actor(actor, query, expected_error=None):
        return sql(f"SET ROLE authenticated; SET test.actor='{actor}'; {query}", expected_error)

    def as_worker(query, expected_error=None):
        return sql(f"SET ROLE service_role; {query}", expected_error)

    def register(host):
        return as_worker(f"SELECT public.erp_comm_manual_deployment('{service}','{environment}','{host}')")

    def policy(actor, operation, expected_error=None, **args):
        command = jsonsql({"op": "policy." + operation, "args": args})
        output = as_actor(actor, f"SELECT public.erp_communications_policy_v1({command})", expected_error)
        return json.loads(output) if output else None

    def permit(actor, feature, command):
        payload = {
            "scope": "communications", "feature": feature, "actorId": str(actor), "operationId": key(),
            "liabilityEndsAt": None, "upperBoundMicros": "0", "hostServiceId": service,
            "hostEnvironmentId": environment, "hostDeploymentId": deployment,
            "binding": {"actorSessionId": session(actor), "command": command},
        }
        issued = json.loads(as_worker(f"SELECT public.erp_comm_budget_command('reserve',{jsonsql(payload)})"))
        assert issued["ok"], issued
        return issued["permitId"]

    def chat(actor, op, feature="chat", **args):
        command = {"op": "chat." + op, "args": args}
        command["_budgetPermitId"] = permit(actor, feature, command)
        return json.loads(as_actor(actor, f"SELECT public.erp_chat_v1({jsonsql(command)})"))

    def poll(host, attempt, expected_error=None):
        output = as_worker(f"SELECT public.erp_chat_stage_manual_claim('{host}','{attempt}')", expected_error)
        return json.loads(output) if output else None

    def finish(host, upload, attempt, absent, expected_error=None):
        output = as_worker(f"SELECT public.erp_chat_stage_manual_finish('{host}','{upload}','{attempt}',{str(absent).lower()})", expected_error)
        return json.loads(output) if output else None

    def open_stage(upload, expected_error=None):
        actor = 2
        args = {"uploadId": upload, "actorId": str(actor), "sessionId": session(actor)}
        ticket = permit(actor, "media_upload", {"op": "chat.stageOpen", "args": args})
        output = as_worker(f"SELECT public.erp_chat_stage_open('{upload}',{actor},'{session(actor)}','{ticket}')", expected_error)
        return json.loads(output) if output else None

    assert register(deployment) == "f"
    poll(deployment, key(), "PT503")
    policy(2, "accept", "PT503", version="terms-v1", clientMutationId=key())
    sql(f"""
        UPDATE erp_comm_cost.authority SET owner_auth_id='{owner}',owner_binding_evidence='isolated fixture';
        UPDATE erp_private.comms_chat_gate SET enabled=true;
        SELECT erp_comm_cost.activate_manual_authorization('{owner}','{service}','{environment}',
          ARRAY['chat','media_upload','media_download','export']::erp_comm_cost.feature[], 'isolated native fixture');
    """)
    assert register(deployment) == "t"
    assert register(standby) == "t"
    assert sql("SELECT count(*) FROM erp_comm_cost.approval") == "0"
    as_actor(2, f"SELECT public.erp_chat_stage_manual_claim('{deployment}','{key()}')", "42501")
    policy(7, "accept", "42501", version="terms-v1", clientMutationId=key())
    policy(2, "accept", "PT409", version="stale", clientMutationId=key())
    for actor in (2, 3):
        assert policy(actor, "accept", version="terms-v1", clientMutationId=key())["version"] == "terms-v1"
    assert sql("SELECT count(*) FROM erp_comm_cost.control_debit") == "0"
    conversation = chat(2, "direct", peerProfileId="3", clientMutationId=key())["id"]

    sql("UPDATE public.user_roles SET branch_id=12 WHERE user_profile_id=2 AND role_id=2")
    assert sql("SELECT count(*) FROM erp_private.comms_history_slots WHERE subject=2 AND permit IS NULL AND kind='assignment'") == "1"
    assert sql("SELECT dirty FROM erp_private.comms_scope_watch WHERE profile_id=2") == "f"
    stock = chat(1, "historyCapacity", slotCount=2)
    assert stock == {"prepared": 2, "usableUntil": "infinity"}, stock
    sql("UPDATE public.user_roles SET branch_id=11 WHERE user_profile_id=2 AND role_id=2")
    assert sql("SELECT count(*) FROM erp_private.comms_history_slots WHERE subject=2 AND permit IS NOT NULL") == "1"

    def begin_upload():
        opened = chat(2, "uploadBegin", "media_upload", conversationId=conversation,
                      filename="fixture.pdf", mime="application/pdf", byteLength=48, clientMutationId=key())
        return opened["uploadId"]

    attached, abandoned = begin_upload(), begin_upload()
    open_stage(attached, "PT503")
    assert poll(deployment, key())["job"] is None
    assert open_stage(attached)["state"] == "reserved"
    assert open_stage(abandoned)["state"] == "reserved"

    def object_write(upload):
        meta = jsonsql({"size": 48, "mimetype": "application/pdf"})
        return f"INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('erp-chat-media','{upload}',{meta})"

    sql(object_write(attached))
    sql(f"DELETE FROM storage.objects WHERE name='{attached}'", "42501")
    verify = {"uploadId": attached, "actorId": "2", "sessionId": session(2), "byteLength": 48,
              "mime": "application/pdf", "sha256": "a" * 64}
    ticket = permit(2, "media_upload", {"op": "chat.uploadVerified", "args": verify})
    confirmed = as_worker(f"SELECT public.erp_chat_upload_verified('{attached}',2,'{session(2)}',48,'application/pdf','{'a' * 64}','{ticket}')")
    assert json.loads(confirmed)["state"] == "verified"
    chat(2, "send", conversationId=conversation, uploadIds=[attached], clientMutationId=key())
    assert sql(f"SELECT retained_at IS NOT NULL FROM erp_comm_cost.cleanup_resource WHERE resource_id='erp-chat-media/{attached}'") == "t"
    sql(f"DELETE FROM storage.objects WHERE name='{attached}'", "42501")

    attachment = sql(f"SELECT id FROM erp_private.chat_attachments WHERE upload='{attached}'")
    command = {"op": "chat.attachmentBind", "args": {"attachmentId": attachment, "mode": "participant"}}
    bound = as_actor(2, f"SELECT public.erp_chat_attachment_bind('{attachment}','participant','{permit(2, 'media_download', command)}')")
    assert json.loads(bound)["path"] == attached
    as_actor(6, f"SELECT public.erp_chat_attachment_bind('{attachment}','participant','{permit(6, 'media_download', command)}')", "PT404")
    export_request = {"op": "chat.exportPage", "args": {"conversationId": conversation, "mode": "participant",
                      "from": None, "until": None, "after": "0", "limit": 12, "expected": None}}
    export = as_actor(2, f"SELECT public.erp_chat_export_page('{conversation}','participant',NULL,NULL,0,12,NULL,'{permit(2, 'export', export_request)}')")
    assert len(json.loads(export)["items"]) == 1

    sql(object_write(abandoned))

    sql("INSERT INTO erp_comm_cost.pause(scope,feature,reason) VALUES ('communications','chat','fixture stop'),('communications','media_upload','fixture stop')")
    assert policy(2, "block", targetProfileId="3", blocked=True, clientMutationId=key())["blocked"]
    assert policy(2, "report", kind="user", targetId="3", reason="privacy", clientMutationId=key())["caseId"]
    sql(f"UPDATE storage.objects SET metadata='{{\"size\":48}}' WHERE name='{abandoned}'", "42501")
    as_worker(f"SELECT public.erp_chat_stage_abort('{abandoned}',2,'{session(2)}')")
    assert poll(standby, key())["job"] is None, "Cleanup must wait for the outstanding Storage write lease"

    sql(f"UPDATE erp_private.chat_uploads SET write_lease_until=clock_timestamp()-interval '1 second',"
        f"next_cleanup_at=clock_timestamp()-interval '1 second' WHERE id='{abandoned}'; "
        f"UPDATE erp_private.chat_manual_cleanup_worker SET last_poll_at=clock_timestamp()-interval '1 minute' WHERE deployment_id='{deployment}'")
    attempt = key()
    assert poll(deployment, attempt)["job"]["uploadId"] == abandoned
    finish(standby, abandoned, attempt, True, "PT404")
    sql(f"UPDATE erp_private.chat_uploads SET cleanup_lease_until=clock_timestamp()-interval '1 second',"
        f"next_cleanup_at=clock_timestamp()-interval '1 second' WHERE id='{abandoned}'; "
        f"UPDATE erp_private.chat_manual_cleanup_worker SET last_poll_at=clock_timestamp()-interval '1 minute' WHERE deployment_id='{standby}'")
    takeover = key()
    assert poll(standby, takeover)["job"]["uploadId"] == abandoned
    finish(deployment, abandoned, attempt, True, "PT404")
    sql(f"DELETE FROM storage.objects WHERE name='{abandoned}'")
    assert finish(standby, abandoned, takeover, True)["confirmed"]
    assert finish(standby, abandoned, takeover, True)["confirmed"]
    assert sql(f"SELECT cleanup_phase FROM erp_private.chat_uploads WHERE id='{abandoned}'") == "cleaned"
    assert sql(f"SELECT count(*) FROM storage.objects WHERE name='{attached}'") == "1"
    print("PASS exact manual terms, actor and scope history, media stage liveness, retained object, pause, safe cleanup takeover")


if __name__ == "__main__":
    main()
