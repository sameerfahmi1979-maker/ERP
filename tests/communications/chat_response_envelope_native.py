"""Exercise the chat RPC response ceiling against a disposable local PG17 fixture."""

import argparse
import json
import pathlib
import subprocess
import uuid

from native_pg_fallback import NativePgDockerShim


ROOT = pathlib.Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase/migrations"
RESPONSE_BYTES = 1_966_080
SIZE_ERROR = "Chat response exceeds supported size"
PREDECESSORS = (
    "20261123094907_erp_communications_chat_v1.sql",
    "20261123095158_erp_communication_budget_v1.sql",
    "20261124152200_erp_chat_upload_retry_status.sql",
)


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def run(migration):
    fixture = "erp-chat-response-" + uuid.uuid4().hex[:12]
    with NativePgDockerShim(label="chat-response") as lab:
        lab.run(["docker", "run", "--name", fixture], check=True)

        def sql(statement):
            return lab.run(
                ["docker", "exec", "-i", fixture, "psql", "-XqAt", "-U", "postgres",
                 "-d", "postgres", "-v", "ON_ERROR_STOP=1"],
                input=statement, text=True, capture_output=True, check=True,
            ).stdout.strip()

        def ticket(actor, command):
            return sql(f"SELECT public.fixture_chat_permit({actor},'chat',{literal(json.dumps(command))})")

        def request(actor, command, permit=None):
            payload = dict(command)
            if permit is None and command["op"] not in ("chat.actor", "communications.profile"):
                permit = ticket(actor, command)
            if permit is not None:
                payload["_budgetPermitId"] = permit
            output = sql(f"""
                BEGIN;
                SET LOCAL ROLE authenticated;
                SET LOCAL test.actor = '{actor}';
                WITH reply AS MATERIALIZED (
                  SELECT public.erp_chat_v1({literal(json.dumps(payload))}) AS value
                )
                SELECT jsonb_build_object(
                  'bytes', pg_catalog.octet_length(value::text),
                  'value', CASE WHEN pg_catalog.octet_length(value::text) < 16384 THEN value END
                ) FROM reply;
                SELECT coalesce(nullif(current_setting('response.status', true),''),'200');
                COMMIT;
            """).splitlines()
            response = json.loads(output[0])
            response["status"] = int(output[1])
            return response

        def consumed(permit):
            return sql(f"SELECT consumed_at IS NOT NULL FROM erp_comm_cost.reservation WHERE permit_id={literal(permit)}") == "t"

        def assert_size_denied(response):
            assert response["status"] == 413, f"Oversized RPC payload escaped with status {response['status']} and {response['bytes']} bytes"
            assert response["value"] == {
                "code": "PT413", "message": SIZE_ERROR, "hint": None, "details": None,
            }, response
            assert response["bytes"] < 256, response

        sql((ROOT / "tests/communications/chat_fixture.sql").read_text(encoding="utf-8"))
        for name in PREDECESSORS:
            sql((MIGRATIONS / name).read_text(encoding="utf-8-sig"))
        if migration is not None:
            sql(migration.read_text(encoding="utf-8"))
        sql("""
            UPDATE erp_private.comms_chat_gate SET enabled=true;
            UPDATE erp_comm_cost.authority SET owner_auth_id=lpad('1',32,'0')::uuid,
              owner_binding_evidence='synthetic chat envelope fixture';
            INSERT INTO erp_private.comms_policy_versions VALUES ('test',true);
            INSERT INTO erp_private.comms_policy_acceptances(profile_id,version)
              SELECT id,'test' FROM public.user_profiles;
        """)
        assert sql("""
            SELECT has_function_privilege('authenticated','public.erp_chat_v1(jsonb)','EXECUTE')
               AND NOT has_function_privilege('anon','public.erp_chat_v1(jsonb)','EXECUTE')
               AND NOT has_function_privilege('service_role','public.erp_chat_v1(jsonb)','EXECUTE')
        """) == "t"
        profile = request(2, {"op": "communications.profile", "args": {}})
        assert profile["status"] == 200 and profile["value"]["profileId"] == "2"

        contact = {"op": "chat.direct", "args": {
            "peerProfileId": "3", "clientMutationId": str(uuid.uuid4()),
        }}
        opened = request(2, contact)
        assert opened["status"] == 200
        conversation = opened["value"]["id"]
        for body in ("first", "second"):
            post = {"op": "chat.send", "args": {
                "conversationId": conversation, "body": body, "clientMutationId": str(uuid.uuid4()),
            }}
            sent = request(2, post)
            assert sent["status"] == 200
            if body == "first":
                first = sent["value"]["id"]

        # Seed a historical large value directly in the synthetic database.
        # Encoding each stored character takes four UTF-8 bytes.
        sql(f"""
            UPDATE erp_private.chat_messages SET body=repeat(chr(128578),{RESPONSE_BYTES // 4})
              WHERE id={literal(first)};
        """)
        history = {"op": "chat.messages", "args": {
            "conversationId": conversation, "mode": "participant", "limit": 2,
        }}
        blocked_read = ticket(3, history)
        assert_size_denied(request(3, history, blocked_read))
        assert consumed(blocked_read), "Rejected response left its one-use permit available"
        try:
            request(3, history, blocked_read)
        except subprocess.CalledProcessError as error:
            assert "budget_permit_unavailable" in error.stderr, error.stderr
        else:
            raise AssertionError("Rejected history permit was reusable")
        smaller = request(3, {**history, "args": {**history["args"], "limit": 1}})
        assert smaller["status"] == 200
        assert [row["body"] for row in smaller["value"]["items"]] == ["second"]
        assert smaller["value"]["nextCursor"], "Smaller complete page lost its cursor"
        assert sql(f"SELECT octet_length(body) FROM erp_private.chat_messages WHERE id={literal(first)}") == str(RESPONSE_BYTES)

        # A write can also return a large response when projecting stored ERP data.
        sql(f"UPDATE public.user_profiles SET full_name=repeat(chr(128578),{RESPONSE_BYTES // 4}) WHERE id=6")
        mutation = str(uuid.uuid4())
        new_direct = {"op": "chat.direct", "args": {"peerProfileId": "6", "clientMutationId": mutation}}
        blocked_write = ticket(2, new_direct)
        assert_size_denied(request(2, new_direct, blocked_write))
        assert consumed(blocked_write), "Rejected mutation left its one-use permit available"
        assert sql("SELECT count(*) FROM erp_private.chat_conversations WHERE direct_low=2 AND direct_high=6") == "0"
        assert sql(f"SELECT count(*) FROM erp_private.chat_mutations WHERE actor=2 AND mutation={literal(mutation)}") == "0"
        sql("UPDATE public.user_profiles SET full_name='User 6' WHERE id=6")
        retry = request(2, new_direct)
        assert retry["status"] == 200
        assert request(2, new_direct)["value"] == retry["value"]
        assert sql("SELECT count(*) FROM erp_private.chat_conversations WHERE direct_low=2 AND direct_high=6") == "1"
        assert sql(f"SELECT count(*) FROM erp_private.chat_mutations WHERE actor=2 AND mutation={literal(mutation)}") == "1"
        print("PASS chat UTF-8 response ceiling, paging, consumed denials, and atomic mutation retry")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    choice = cli.add_mutually_exclusive_group(required=True)
    choice.add_argument("--baseline", action="store_true", help="Assert the new contract on old SQL")
    choice.add_argument("--migration", type=pathlib.Path, help="Apply the candidate migration to the fixture")
    options = cli.parse_args()
    if options.migration is not None and options.migration.resolve().parent != MIGRATIONS.resolve():
        cli.error("Select a migration from the workspace migrations directory")
    try:
        run(options.migration)
    except subprocess.CalledProcessError as failure:
        print(failure.stderr)
        raise SystemExit(failure.returncode) from failure
