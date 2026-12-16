"""Regression checks using the exact chat-refresh migration on disposable local PostgreSQL."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import uuid

from native_pg_fallback import NativePgDockerShim


ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase/migrations"
MIGRATION = MIGRATIONS / "20261130043810_erp_comm_interactive_chat_refresh.sql"
PREDECESSORS = (
    "20261123094907_erp_communications_chat_v1.sql",
    "20261123095158_erp_communication_budget_v1.sql",
    "20261124085000_erp_comm_pilot_baseline_retention.sql",
    "20261124085200_erp_comm_pilot_host_window.sql",
    "20261124085300_erp_comm_pilot_baseline_collector.sql",
    "20261124152200_erp_chat_upload_retry_status.sql",
    "20261130042716_erp_comm_chat_response_envelope.sql",
    "20261130042840_erp_comm_host_permit_admission_recheck.sql",
)
SIZE_LIMIT = 1_966_080


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def jsonsql(value):
    return literal(json.dumps(value)) + "::jsonb"


def main():
    fixture = "erp-chat-refresh-" + uuid.uuid4().hex[:12]
    with NativePgDockerShim(label="chat-refresh") as lab:
        lab.run(["docker", "run", "--name", fixture], check=True)

        def run(statement, check=True):
            proc = lab.run(
                ["docker", "exec", "-i", fixture, "psql", "-XqAt", "-U", "postgres",
                 "-d", "postgres", "-v", "ON_ERROR_STOP=1"],
                input=statement, text=True, capture_output=True,
            )
            if check and proc.returncode:
                raise RuntimeError(proc.stderr)
            return proc

        def sql(statement):
            return run(statement).stdout.strip()

        def permit(actor, command):
            return sql(f"SELECT public.fixture_chat_permit({actor},'chat',{jsonsql(command)})")

        def call(actor, command, permit_id=None, allowed=True):
            permit_id = permit_id or permit(actor, command)
            data = {**command, "_budgetPermitId": permit_id}
            rpc = "erp_chat_refresh_v1" if command["op"] == "chat.refresh" else "erp_chat_v1"
            result = run(f"""
                BEGIN;
                SET LOCAL ROLE authenticated;
                SET LOCAL test.actor = '{actor}';
                SELECT public.{rpc}({jsonsql(data)});
                SELECT coalesce(nullif(current_setting('response.status',true),''),'200');
                COMMIT;
            """, check=allowed)
            if not allowed:
                assert result.returncode, result.stdout
                return result.stderr
            reply, status = result.stdout.strip().splitlines()
            return int(status), json.loads(reply)

        def consumed(permit_id):
            return sql(f"SELECT consumed_at IS NOT NULL FROM erp_comm_cost.reservation WHERE permit_id={literal(permit_id)}") == "t"

        sql((ROOT / "tests/communications/chat_fixture.sql").read_text(encoding="utf-8"))
        for name in PREDECESSORS:
            sql((MIGRATIONS / name).read_text(encoding="utf-8-sig"))
        baseline_identity_sql = (
            "SELECT concat_ws('|',oid,proowner,proacl,prosecdef,proconfig) FROM pg_proc "
            "WHERE oid='erp_comm_cost.command(text,jsonb)'::regprocedure"
        )
        baseline_identity = sql(baseline_identity_sql)
        sql("""
            UPDATE erp_private.comms_chat_gate SET enabled=true;
            UPDATE erp_comm_cost.authority SET owner_auth_id=lpad('1',32,'0')::uuid,
              owner_binding_evidence='synthetic refresh fixture';
            INSERT INTO erp_private.comms_policy_versions VALUES ('test',true);
            INSERT INTO erp_private.comms_policy_acceptances(profile_id,version)
              SELECT id,'test' FROM public.user_profiles;
            INSERT INTO erp_comm_cost.proof(operation_id,scope,actor_id,feature,operational_stop_by,
              valid_until,max_meter_age,retained_at_zero_cost_evidence,shutdown_evidence,headroom_micros)
              SELECT op,'communications','2','chat',now()+interval '1 minute',now()+interval '1 minute',
                interval '1 minute','synthetic continuing retention','synthetic stopped',0
              FROM (VALUES ('legacy-chat-proof'),('direct-probe-proof')) p(op);
            INSERT INTO erp_comm_cost.standing_envelope VALUES('communications','chat','legacy-chat-proof',true);
        """)
        status, direct = call(2, {"op": "chat.direct", "args": {
            "peerProfileId": "3", "clientMutationId": str(uuid.uuid4()),
        }})
        assert status == 200, direct
        conversation = direct["id"]

        def probe(seq):
            return {"op": "chat.refresh", "args": {
                "version": 1, "conversationId": conversation, "afterChangeSeq": str(seq),
            }}

        def reserve(op, command, actor=2, deployment=None):
            payload = {
                "feature": "chat", "scope": "communications", "operationId": op, "actorId": str(actor),
                "upperBoundMicros": "0", "liabilityEndsAt": None,
                "binding": {"actorSessionId": str(uuid.UUID(int=actor)), "command": command},
            }
            if deployment:
                payload["hostDeploymentId"] = deployment
                payload["liabilityEndsAt"] = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
            return json.loads(sql(
                f"SET ROLE service_role; SELECT public.erp_comm_budget_command('reserve',{jsonsql(payload)})"
            ))

        assert reserve("legacy-probe-attempt", probe(0))["reason"] != "command_profile_unavailable"
        assert reserve("direct-probe-proof", probe(0))["reason"] != "command_profile_unavailable"
        pre_migration = run("SELECT to_regprocedure('public.erp_chat_refresh_v1(jsonb)')")
        assert pre_migration.stdout.strip() == ""
        sql(MIGRATION.read_text(encoding="utf-8"))
        assert sql(baseline_identity_sql) == baseline_identity
        assert reserve("legacy-probe-attempt", probe(0)) == {"ok": False, "reason": "command_profile_unavailable"}
        assert reserve("direct-probe-proof", probe(0)) == {"ok": False, "reason": "command_profile_unavailable"}
        assert reserve("ordinary-legacy-attempt", {"op": "chat.messages", "args": {}})["reason"] != "command_profile_unavailable"
        print("Exact-only host budget enforcement preserves ordinary legacy operations")

        assert sql("""
            SELECT has_function_privilege('authenticated','public.erp_chat_refresh_v1(jsonb)','EXECUTE')
              AND NOT has_function_privilege('anon','public.erp_chat_refresh_v1(jsonb)','EXECUTE')
              AND NOT has_function_privilege('service_role','public.erp_chat_refresh_v1(jsonb)','EXECUTE')
        """) == "t"

        for index in range(14):
            status, reply = call(2, {"op": "chat.send", "args": {
                "conversationId": conversation, "body": f"test message {index}",
                "clientMutationId": str(uuid.uuid4()),
            }})
            assert status == 200, reply

        summary_args = {"conversationId": conversation, "mode": "participant"}
        _, summary = call(3, {"op": "chat.conversation", "args": summary_args})
        revision = summary["changeSeq"]
        _, ordinary_page = call(3, {"op": "chat.messages", "args": {**summary_args, "limit": 12}})
        status, changed = call(3, probe(0))
        assert status == 200 and changed == {
            "version": 1, "conversationId": conversation, "changeSeq": revision,
            "changed": True, "messages": ordinary_page,
        }, changed
        assert len(changed["messages"]["items"]) == 12 and isinstance(changed["messages"]["nextCursor"], str)
        exact = probe(revision)
        exact_permit = permit(3, exact)
        assert call(3, exact, exact_permit) == (200, {
            "version": 1, "conversationId": conversation, "changeSeq": revision, "changed": False,
        })
        assert consumed(exact_permit)
        assert "budget_permit_unavailable" in call(3, exact, exact_permit, allowed=False)
        assert "budget_permit_unavailable" in call(2, exact, permit(3, exact), allowed=False)
        assert "budget_permit_unavailable" in call(3, exact, permit(3, probe(0)), allowed=False)
        print("Cross-company participant refresh matches normal paging and exact one-use binding")

        for actor in (1, 4):
            wrong_user = permit(actor, exact)
            status, denied = call(actor, exact, wrong_user)
            assert status == 404 and denied["code"] == "PT404" and consumed(wrong_user), denied
        assert "Active session required" in call(7, exact, allowed=False)
        future = probe(int(revision) + 1)
        future_permit = permit(3, future)
        status, denied = call(3, future, future_permit)
        assert status == 409 and denied["code"] == "PT409" and consumed(future_permit), denied
        malformed = {**exact, "args": {**exact["args"], "mode": "review"}}
        malformed_permit = permit(3, malformed)
        assert "Invalid chat refresh request" in call(3, malformed, malformed_permit, allowed=False)
        assert not consumed(malformed_permit)
        print("Revoked/non-member sessions and stale/future revisions stay fail-closed")

        sql(f"""
            UPDATE erp_private.chat_messages SET body=repeat(chr(128578),{SIZE_LIMIT // 4})
             WHERE conversation={literal(conversation)} AND seq=14;
        """)
        large = probe(0)
        large_permit = permit(3, large)
        status, denied = call(3, large, large_permit)
        assert status == 413 and denied == {
            "code": "PT413", "message": "Chat response exceeds supported size",
            "details": None, "hint": None,
        } and consumed(large_permit), denied
        print("Multibyte overflow returns fixed 413 and consumes the funded attempt")


if __name__ == "__main__":
    main()
