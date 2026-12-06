"""Run with psycopg2 and PGHOST/PGPORT/PGUSER on a disposable loopback PostgreSQL database."""
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import psycopg2

HERE = Path(__file__).resolve().parent
MIGRATIONS = HERE.parents[2] / "supabase" / "migrations"
DATABASE = "dms_desktop_cancel_test"
CALL = "SELECT public.dms_cancel_desktop_renewal(%s,%s,%s,%s)"
MIGRATION = MIGRATIONS / "20261206143119_dms_atomic_desktop_renewal_cancel.sql"
ROUTINES = {
    "20260923062254_f03_auth_principal_and_lifecycle.sql": [
        "erp_private.session_is_valid", "public.f03_current_session_valid", "erp_private.business_principal_is_active"],
    "20260923070453_f03_employee_subject_scopes.sql": ["public.current_user_profile_id"],
    "20260923071412_f03_document_scope_and_content_policy.sql": ["public.f03_has_document_permission"],
    "20261016111938_integration_perf_document_lineage.sql": ["erp_private.document_permission"],
    "20261031084203_ai_mod04_preparation_rereview.sql": ["erp_private.ai_mod04_lock_profile_authority"],
    "20261121120033_mobile_dms_requests_and_receipts.sql": ["erp_private.mobile_dms_increment_revision"],
}


def shipped_routine(source, name):
    pattern = r"^CREATE (?:OR REPLACE )?FUNCTION " + re.escape(name) + r"\s*\(.*?\bAS\s+(\$\w*\$).*?\1;"
    match = re.search(pattern, source, re.MULTILINE | re.DOTALL | re.IGNORECASE)
    if not match:
        raise ValueError(f"Missing shipped routine {name}")
    return match.group()


def one(connection, sql, args=()):
    with connection.cursor() as cur:
        cur.execute(sql, args)
        return cur.fetchone()[0]


def bootstrap(connection):
    assert one(connection, "SELECT current_database()") == DATABASE
    assert one(connection, "SELECT to_regnamespace('auth') IS NULL AND to_regnamespace('erp_private') IS NULL")
    with connection.cursor() as cur:
        for role in ("authenticated", "anon", "service_role"):
            if not one(connection, "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname=%s)", (role,)):
                cur.execute(f"CREATE ROLE {role}")
        cur.execute((HERE / "desktop-renewal-cancel-fixture.sql").read_text(encoding="utf-8"))
        # A SQL wrapper may be created before its shipped implementation.
        cur.execute("SET check_function_bodies = off")
        for name, routines in ROUTINES.items():
            source = (MIGRATIONS / name).read_text(encoding="utf-8")
            for routine in routines:
                cur.execute(shipped_routine(source, routine))
        cur.execute("RESET check_function_bodies")
        cur.execute("""CREATE TRIGGER mobile_dms_renewal_revision BEFORE UPDATE ON public.dms_renewal_requests
            FOR EACH ROW EXECUTE FUNCTION erp_private.mobile_dms_increment_revision()""")


def sign_in(connection, actor):
    with connection.cursor() as cur:
        cur.execute("SET LOCAL ROLE authenticated")
        cur.execute("""SELECT set_config('request.jwt.claims',
            jsonb_build_object('sub',md5('user-'||%s::text)::uuid,'session_id',md5('session-'||%s::text)::uuid)::text,true)""",
                    (actor, actor))
        cur.execute("SET LOCAL statement_timeout = '8s'")


def command(connect, actor, args, sql=CALL):
    with closing(connect()) as connection, connection:
        sign_in(connection, actor)
        return one(connection, sql, args)


def refused(expected, operation):
    try:
        operation()
    except psycopg2.Error as exc:
        assert exc.pgcode == expected, (exc.pgcode, expected)
        return
    raise AssertionError(f"Expected refused operation {expected}")


def counts(owner, request):
    return one(owner, """SELECT ARRAY[
      (SELECT count(*) FROM public.dms_document_events WHERE metadata_json->>'renewal_id'=%s::text),
      (SELECT count(*) FROM public.audit_logs WHERE entity_name='dms_renewal_requests' AND entity_id=%s),
      (SELECT count(*) FROM erp_private.desktop_renewal_cancel_receipts WHERE renewal_id=%s)]""",
               (request, request, request))


def wait_for_block(owner, blocker):
    for _ in range(100):
        if one(owner, "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE %s=ANY(pg_blocking_pids(pid)))", (blocker,)):
            return
        time.sleep(0.03)
    raise AssertionError("The concurrent command did not wait for the first transaction")


def exercise(connect, owner):
    run = lambda actor, request, document=1, revision=1, reason="Synthetic reason": command(
        connect, actor, (request, document, revision, reason))
    assert one(owner, """SELECT has_function_privilege('authenticated', 'public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text)', 'EXECUTE')
        AND NOT has_function_privilege('anon', 'public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text)', 'EXECUTE')
        AND NOT has_function_privilege('service_role', 'public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text)', 'EXECUTE')
        AND NOT has_table_privilege('authenticated','erp_private.desktop_renewal_cancel_receipts','SELECT')""")
    for actor, request, document in [(2,1,1),(3,1,1),(4,1,1),(1,2,2),(1,3,3),(1,4,4),(1,5,5),(1,2,1)]:
        refused("42501", lambda: run(actor, request, document))
    for terminal in (6,7):
        refused("PT409", lambda: run(1, terminal))
    refused("PT409", lambda: run(1, 1, revision=2))
    assert counts(owner, 1) == [0,0,0]
    receipt = run(1, 1)
    assert receipt == dict(requestId=1, documentId=1, status="cancelled", revision=2,
                           eventId=receipt["eventId"], replayed=False)
    assert run(1, 1) == {**receipt, "replayed": True}
    assert counts(owner, 1) == [1,1,1]
    refused("PT409", lambda: run(1, 1, reason="Changed reason"))
    refused("PT409", lambda: run(5, 1))
    assert run(5, 8)["status"] == "cancelled"  # document-scoped DMS administrator
    with owner.cursor() as cur:
        cur.execute("UPDATE auth.sessions SET not_after = now() - interval '1 hour' WHERE id=md5('session-1')::uuid")
        refused("42501", lambda: run(1, 1))
        cur.execute("UPDATE auth.sessions SET not_after = NULL WHERE id=md5('session-1')::uuid")
        cur.execute("UPDATE public.user_roles SET is_active=false WHERE id=1")
        refused("42501", lambda: run(1, 1))
        cur.execute("UPDATE public.user_roles SET is_active=true WHERE id=1")
        cur.execute("ALTER TABLE public.audit_logs ADD CHECK (entity_id <> 9)")
        refused("23514", lambda: run(1,9))
    assert counts(owner, 9) == [0,0,0]
    assert one(owner, "SELECT status='requested' AND workspace_revision=1 FROM public.dms_renewal_requests WHERE id=9")
    with owner.cursor() as cur:
        cur.execute("""CREATE FUNCTION erp_private.redirect_cancel_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.id=16 THEN RETURN NULL; END IF; NEW.status:=OLD.status; RETURN NEW; END $$;
            CREATE TRIGGER zz_cancel_test BEFORE UPDATE ON public.dms_renewal_requests
            FOR EACH ROW WHEN (NEW.id IN (15,16)) EXECUTE FUNCTION erp_private.redirect_cancel_for_test()""")
    for unexpected in (15,16):
        refused("PT409", lambda: run(1,unexpected))
        assert counts(owner, unexpected) == [0,0,0]
    with closing(connect()) as first, ThreadPoolExecutor(max_workers=1) as pool:
        sign_in(first, 1)
        first_receipt = one(first, CALL, (10,1,1,"Synthetic reason"))
        second = pool.submit(run, 1, 10)
        try:
            wait_for_block(owner, first.get_backend_pid())
        finally:
            first.commit()
        assert second.result(timeout=10) == {**first_receipt, "replayed": True}
    assert counts(owner, 10) == [1,1,1]
    with closing(connect()) as revoker:
        with revoker.cursor() as cur:
            cur.execute("UPDATE public.user_roles SET is_active=false WHERE id=1")
            refused("55P03", lambda: run(1,11))
        revoker.commit()
        refused("42501", lambda: run(1,11))
    with owner.cursor() as cur:
        cur.execute("UPDATE public.user_roles SET is_active=true WHERE id=1")
    assert counts(owner, 11) == [0,0,0]
    assert run(1,17,reason=None)["status"] == "cancelled"
    refused("PT409", lambda: run(1,17,reason=""))
    interfaces = ('public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text), '
                  'erp_private.cancel_desktop_renewal(bigint,bigint,bigint,text)')
    with owner.cursor() as cur:
        cur.execute(f"REVOKE EXECUTE ON FUNCTION {interfaces} FROM authenticated")
        refused("42501", lambda: run(1,1))
        assert counts(owner,1) == [1,1,1]
        cur.execute(f"GRANT EXECUTE ON FUNCTION {interfaces} TO authenticated")
    assert run(1,1) == {**receipt, "replayed": True}
    assert counts(owner,1) == [1,1,1]


if __name__ == "__main__":
    if os.environ.get("PGHOST") not in ("127.0.0.1","::1"):
        raise SystemExit("Set PGHOST to the loopback address of your disposable PostgreSQL cluster")
    def connect():
        return psycopg2.connect(dbname=DATABASE, connect_timeout=4)
    if sys.argv[1:] == ["--rpc"]:
        params = json.load(sys.stdin)
        args = tuple(params[key] for key in ("p_request_id","p_document_id","p_reviewed_revision","p_reason"))
        try:
            result = {"data": command(connect, 1, args), "error": None}
        except psycopg2.Error as exc:
            result = {"data": None, "error": {"code": exc.pgcode}}
        print(json.dumps(result))
        raise SystemExit(0)
    with closing(connect()) as owner:
        owner.autocommit = True
        bootstrap(owner)
        with owner.cursor() as cur:
            cur.execute(MIGRATION.read_text(encoding="utf-8"))
        exercise(connect, owner)
    print("Passed desktop cancellation scope, replay, atomic rollback, concurrency, and grant checks.")
