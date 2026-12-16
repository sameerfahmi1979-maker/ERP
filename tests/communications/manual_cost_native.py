"""Exercise the exact manual cost migration and actor permits on isolated PostgreSQL."""
import concurrent.futures
import json
import uuid

from chat_refresh_native import MIGRATIONS, PREDECESSORS, ROOT, jsonsql
from native_pg_fallback import NativePgDockerShim


MIGRATION = MIGRATIONS / "20261130055107_erp_comm_manual_cost_authority.sql"
OWNER = str(uuid.UUID(int=1))
SERVICE = str(uuid.uuid4())
ENVIRONMENT = str(uuid.uuid4())
DEPLOYMENT = str(uuid.uuid4())
FEATURES = "array['chat','media_upload','media_download','export','realtime','ptt_live','sos']::erp_comm_cost.feature[]"


def main():
    name = "erp-manual-cost-" + uuid.uuid4().hex[:12]
    with NativePgDockerShim(label="manual-cost") as lab:
        lab.run(["docker", "run", "--name", name], check=True)

        def run(statement):
            return lab.run(
                ["docker", "exec", "-i", name, "psql", "-XqAt", "-U", "postgres", "-d", "postgres",
                 "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose"],
                input=statement, text=True, capture_output=True,
            )

        def sql(statement):
            proc = run(statement)
            assert proc.returncode == 0, proc.stderr
            return proc.stdout.strip()

        def rejects(statement, code):
            proc = run(statement)
            assert proc.returncode and f"{code}:" in proc.stderr, (proc.stdout, proc.stderr)

        def deploy(deployment=DEPLOYMENT, service=SERVICE, environment=ENVIRONMENT):
            return sql(f"set role service_role; select public.erp_comm_manual_deployment('{service}','{environment}','{deployment}')")

        def reserve_payload(command, feature="chat", actor=2, operation=None):
            payload = {
                "scope": "communications", "feature": feature, "operationId": operation or str(uuid.uuid4()),
                "actorId": str(actor), "upperBoundMicros": "0", "liabilityEndsAt": None,
                "hostServiceId": SERVICE, "hostEnvironmentId": ENVIRONMENT, "hostDeploymentId": DEPLOYMENT,
            }
            session = str(uuid.UUID(int=actor))
            if command is None:
                payload["transportActorSessionId"] = session
            else:
                payload["binding"] = {"actorSessionId": session, "command": command}
            return payload

        def reserve(payload):
            return json.loads(sql(f"set role service_role;select public.erp_comm_budget_command('reserve',{jsonsql(payload)})"))

        def as_actor(actor, statement):
            return f"set test.actor='{actor}';{statement}"

        def status(actor):
            return json.loads(sql(as_actor(actor, f"""
              set role authenticated;
              select public.erp_comm_budget_operator('{actor}','{uuid.UUID(int=actor)}','budget.status','{{"scope":"communications"}}');
            """)))

        def take(permit, command, feature="chat", actor=2):
            return (
                f"select erp_comm_cost.take_permit('{permit}','{feature}','communications','{actor}',{jsonsql(command)});"
            )

        def chat(actor, command, permit=None):
            return as_actor(actor, f"set role authenticated;select public.erp_chat_v1({jsonsql({**command, '_budgetPermitId': permit})})")

        def check_money(permit):
            return sql(f"""
              select r.approval_id is null and r.floor_micros is null and r.reserved_micros is null
                and p.retained_at_zero_cost_evidence is null and p.shutdown_evidence is null and p.headroom_micros is null
                and not exists(select from erp_comm_cost.meter m where m.operation_id=r.operation_id)
                and not exists(select from erp_comm_cost.unit_hold h where h.permit_id=r.permit_id)
                and not erp_comm_cost.permit_prepaid_current(r.permit_id)
                and not erp_comm_cost.permit_baseline_current(r.permit_id)
                and not erp_comm_cost.host_reservation_covered(r)
              from erp_comm_cost.reservation r join erp_comm_cost.proof p using(operation_id) where r.permit_id='{permit}'
            """)

        sql((ROOT / "tests/communications/chat_fixture.sql").read_text(encoding="utf-8"))
        sql((ROOT / "tests/communications/notifications_fixture.sql").read_text(encoding="utf-8"))
        sql("""drop table erp_private.ptt_phones;
          create or replace function auth.jwt() returns jsonb language sql stable as $$
            select jsonb_build_object('session_id',auth.uid(),'amr',jsonb_build_array(
              jsonb_build_object('method','password','timestamp',floor(extract(epoch from now())))))
          $$;""")
        predecessors = {*PREDECESSORS, "20261130043810_erp_comm_interactive_chat_refresh.sql"}
        for suffix in (
            "erp_ptt_control_v1", "erp_ptt_recordings_v1", "erp_communications_notifications_v1", "erp_ptt_sos_v1",
            "erp_communications_policy_v1", "erp_comm_pilot_worker_recovery", "erp_comm_object_storage_baseline",
            "erp_comm_pilot_upload_window", "erp_comm_signed_notification_ticks",
            "erp_comm_notification_rpc_timeout", "erp_comm_finite_notification_activation",
            "erp_ptt_railway_relay_v1", "erp_comm_owner_notification_device", "erp_ptt_relay_recording_worker",
        ):
            predecessors.add(next(MIGRATIONS.glob(f"*_{suffix}.sql")).name)
        for filename in sorted(predecessors):
            sql((MIGRATIONS / filename).read_text(encoding="utf-8-sig"))
        signatures = """
          select oid,proowner,proacl,prosecdef,proconfig from pg_proc
          where oid in ('erp_comm_cost.command(text,jsonb)'::regprocedure,
            'erp_comm_cost.take_service_permit(uuid,text,text,text,uuid,jsonb)'::regprocedure,
            'erp_comm_cost.operator(text,uuid,text,jsonb)'::regprocedure)
          order by oid
        """
        original_identity = sql(signatures)
        sql(MIGRATION.read_text(encoding="utf-8"))
        assert sql(signatures) == original_identity
        assert deploy() == "f"
        command = {"op": "chat.conversations", "args": {"mode": "participant"}}
        request = reserve_payload(command)
        assert reserve(request)["reason"] == "manual_authorization_unavailable"
        assert "costMode" not in status(1)

        for role in ("anon", "authenticated", "service_role"):
            rejects(f"set role {role}; select * from erp_comm_cost.manual_authorization", "42501")
            rejects(f"set role {role}; select erp_comm_cost.activate_manual_authorization('{OWNER}','{SERVICE}','{ENVIRONMENT}',null,'test evidence')", "42501")
            if role != "service_role":
                rejects(f"set role {role}; select public.erp_comm_manual_deployment('{SERVICE}','{ENVIRONMENT}','{DEPLOYMENT}')", "42501")

        sql(f"update erp_comm_cost.authority set owner_auth_id='{OWNER}',owner_binding_evidence='synthetic verified binding'")
        activation = (
            f"select erp_comm_cost.activate_manual_authorization('{OWNER}','{SERVICE}','{ENVIRONMENT}',"
            f"{FEATURES},'synthetic standing test instruction');"
        )
        rejects(activation.replace(OWNER, str(uuid.UUID(int=2))), "42501")
        rejects(activation.replace(FEATURES, "array['chat','chat']::erp_comm_cost.feature[]"), "22023")
        auth_id = sql(activation)
        rejects(activation, "23505")
        assert deploy(service=str(uuid.uuid4())) == "f"
        assert deploy(environment=str(uuid.uuid4())) == "f"
        assert deploy() == "t"
        assert reserve({**request, "hostEnvironmentId": None})["reason"] == "manual_authorization_unavailable"
        assert reserve(reserve_payload({"op": "ptt.press", "args": {}}, "ptt_live"))["reason"] == "command_profile_unavailable"
        assert reserve(reserve_payload({"op": "notifications.registerDevice", "args": {}}, "push"))["reason"] == "manual_authorization_unavailable"
        assert reserve(reserve_payload(command, actor=7))["reason"] == "actor_session_unavailable"
        assert reserve({**request, "actorId": "4"})["reason"] == "actor_session_unavailable"
        assert reserve(reserve_payload(None, "chat"))["reason"] == "command_profile_unavailable"
        rejects(as_actor(1, f"""set role authenticated;
          select public.erp_comm_budget_operator('1','{OWNER}','budget.approve',jsonb_build_object(
            'scope','communications','clientMutationId',gen_random_uuid(),'currency','USD',
            'maxMicros','5000000','endsAt',clock_timestamp()+interval '1 hour','features',jsonb_build_array('chat')));"""), "PT409")

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            first, second = list(executor.map(reserve, (request, request)))
        assert first["ok"] and second["ok"] and first["permitId"] == second["permitId"]
        assert sum(permit["newReservation"] for permit in (first, second)) == 1
        permit = first["permitId"]
        assert check_money(permit) == "t"
        assert reserve({**request, "operationId": request["operationId"], "actorId": "3"})["reason"] == "actor_session_unavailable"
        assert reserve({**request, "feature": "realtime"})["reason"] == "command_profile_unavailable"
        rejects(as_actor(3, take(permit, command, actor=3)), "PT503")
        rejects(as_actor(2, take(permit, {"op": "chat.messages", "args": {}})), "PT503")
        rejects(as_actor(2, take(permit, command, "realtime")), "PT503")
        rejects(as_actor(7, take(permit, command, actor=7)), "42501")
        assert sql(as_actor(2, take(permit, command) + f"select erp_comm_cost.manual_permit_current('{permit}')")) == "t"
        rejects(as_actor(2, take(permit, command)), "PT503")
        assert reserve(request)["reason"] == "operation_closed_or_changed"
        pilot_permit = sql(f"select public.fixture_chat_permit(2,'chat',{jsonsql(command)})")
        sql(as_actor(2, take(pilot_permit, command)))
        assert sql(f"select not erp_comm_cost.is_manual_permit('{pilot_permit}')") == "t"

        direct = {"op": "chat.direct", "args": {"peerProfileId": "3", "clientMutationId": str(uuid.uuid4())}}
        direct_permit = reserve(reserve_payload(direct))["permitId"]
        direct_take = as_actor(2, "begin;" + take(direct_permit, direct))
        check_effect = f"select erp_comm_cost.claim_effect('{direct_permit}',{jsonsql(direct)},'chat_direct_members',3);"
        rejects(direct_take + check_effect, "PT503")
        rejects(direct_take + check_effect.replace("'chat_direct_members',3", "'chat_mentions',1"), "PT503")
        assert sql(f"select consumed_at is null from erp_comm_cost.reservation where permit_id='{direct_permit}'") == "t"

        sql("update erp_private.comms_chat_gate set enabled=true")
        rejects(chat(2, direct, direct_permit), "42501")
        sql("""insert into erp_private.comms_policy_versions(version,is_current,terms_text) values('fixture',true,'fixture');
          insert into erp_private.comms_policy_acceptances(profile_id,version) select id,'fixture' from public.user_profiles;""")
        reply = json.loads(sql(chat(2, direct, direct_permit)))
        conversation = reply["id"]
        assert sql(f"select items from erp_comm_cost.effect_claim where permit_id='{direct_permit}' and effect='chat_direct_members'") == "2"
        message = {"op": "chat.messages", "args": {"conversationId": conversation, "mode": "participant"}}
        message_permit = reserve(reserve_payload(message, actor=6))["permitId"]
        rejects(chat(6, message, message_permit), "PT404")

        relay = {"op": "ptt.relay.press", "args": {}}
        relay_permit = reserve(reserve_payload(relay, "ptt_live"))["permitId"]
        relay_scan = f"select erp_comm_cost.ptt_receipt_scan_limit('{relay_permit}',{jsonsql(relay)})"
        rejects(as_actor(2, relay_scan), "PT503")
        assert sql(as_actor(2, "begin;" + take(relay_permit, relay, "ptt_live") + relay_scan + ";commit;")) == "250"

        sos = {"op": "sos.send", "args": {}}
        sos_permit = reserve(reserve_payload(sos, "sos"))["permitId"]
        sos_take = as_actor(2, "begin;" + take(sos_permit, sos, "sos"))
        sos_envelope = f"select erp_comm_cost.require_sos_envelope('{sos_permit}',250,250);"
        rejects(sos_take + sos_envelope.replace(",250,250", ",251,250"), "PT503")
        sql(sos_take + sos_envelope + "commit;")
        assert sql(f"select devices from erp_comm_cost.sos_claim where permit_id='{sos_permit}'") == "250"

        upload = reserve(reserve_payload(None, "media_upload"))
        assert upload["ok"] and check_money(upload["permitId"]) == "t"
        rejects(as_actor(2, take(upload["permitId"], {"op": "@transport"}, "media_upload")), "PT503")
        export = reserve(reserve_payload(None, "export"))
        assert export["spool"]["bytesPerSlot"] == "4294967296"

        owner_view = status(1)
        assert owner_view["costMode"] == "manual" and owner_view["approval"] is None
        assert isinstance(owner_view["manualUsage"]["since"], str)
        assert {"feature": "media_upload", "operation": "permit_consumed", "units": "1"} in owner_view["manualUsage"]["byFeature"]
        assert "manualUsage" not in status(2)
        sql(f"insert into erp_comm_cost.alert_recipient(auth_id) values('{uuid.UUID(int=2)}')")
        assert status(2)["manualUsage"] == owner_view["manualUsage"]

        cross_deployment = str(uuid.uuid4())
        assert deploy(cross_deployment) == "t"
        new_host_request = {**reserve_payload(command), "hostDeploymentId": cross_deployment}
        new_host_permit = reserve(new_host_request)["permitId"]
        assert reserve({**new_host_request, "hostDeploymentId": DEPLOYMENT})["reason"] == "operation_closed_or_changed"
        sql(as_actor(1, f"""set role authenticated;
          select public.erp_comm_budget_operator('1','{OWNER}','budget.pause',jsonb_build_object(
            'scope','communications','clientMutationId',gen_random_uuid(),'feature','chat','reason','test emergency pause'));"""))
        assert reserve(reserve_payload(command))["reason"] == "feature_paused"
        rejects(as_actor(2, take(new_host_permit, command)), "PT503")
        assert status(1)["paused"]["chat"] == "test emergency pause"
        assert sql("select erp_comm_cost.manual_policy_control_enabled()") == "t"
        sql("delete from erp_comm_cost.pause where feature='chat'")
        sql(f"update erp_comm_cost.reservation set issued_at=clock_timestamp()-interval '2 minutes', expires_at=clock_timestamp()-interval '1 second' where permit_id='{new_host_permit}'")
        rejects(as_actor(2, take(new_host_permit, command)), "PT503")

        pilot = {k: v for k, v in reserve_payload(command).items() if not k.startswith("host")}
        assert reserve(pilot)["reason"] == "billing_evidence_unavailable"
        revoked_permit = reserve(reserve_payload(command))["permitId"]
        assert sql(f"""begin; update public.user_profiles set must_change_password=true where id=1;
          select not erp_comm_cost.manual_permit_current('{revoked_permit}');rollback;""") == "t"
        assert sql(f"select erp_comm_cost.revoke_manual_authorization('{auth_id}')") == "t"
        assert reserve(reserve_payload(command))["reason"] == "manual_authorization_unavailable"
        rejects(as_actor(2, take(revoked_permit, command)), "PT503")
        assert sql(f"select erp_comm_cost.manual_deployment_known('{cross_deployment}')") == "t"
        cleanup_deployment = str(uuid.uuid4())
        assert deploy(cleanup_deployment) == "t"
        assert sql(f"""select erp_comm_cost.manual_deployment_known('{cleanup_deployment}')
          and not erp_comm_cost.manual_authorization_current('chat','{cleanup_deployment}')""") == "t"
        assert "costMode" not in status(1)

    print("Manual cost authorization, host rotation, one-use actor bindings, technical effects, usage, pause/revoke and retained pilot guards passed")


if __name__ == "__main__":
    main()
