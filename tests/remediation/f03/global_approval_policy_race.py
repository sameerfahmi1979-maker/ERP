"""Test concurrent privilege revocation in a fresh database on an isolated local PG cluster.

Set PGHOST=127.0.0.1, PGPORT and synthetic cluster credentials. Supply the psql
executable as the sole argument. The disposable cluster owns all test resources.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

import psycopg2


def main():
    if os.environ.get("PGHOST") != "127.0.0.1" or not os.environ.get("PGPORT"):
        raise RuntimeError("An explicitly configured disposable loopback cluster is required")
    if os.environ.get("PGSERVICE") or os.environ.get("PGHOSTADDR") not in (None, "127.0.0.1"):
        raise RuntimeError("Indirect connection targets are prohibited")
    database = "approval_race_" + uuid.uuid4().hex
    owner = psycopg2.connect(dbname="postgres")
    owner.autocommit = True
    with owner.cursor() as cursor:
        cursor.execute("CREATE DATABASE " + database)
    owner.close()
    fixture = Path(__file__).with_name("global-approval-policy.native.sql")
    subprocess.run([sys.argv[1], "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", database, "-f", str(fixture)], check=True)
    for case in ("role", "session", "account"):
        run_case(database, case)


def run_case(database, case):
    target = "a0000000-0000-4000-8000-000000000002"
    lock = psycopg2.connect(dbname=database)
    author = psycopg2.connect(dbname=database)
    revoke = psycopg2.connect(dbname=database)
    revoke.autocommit = True

    def attempt_save():
        try:
            with author, author.cursor() as cursor:
                cursor.execute("SET LOCAL ROLE authenticated")
                claims = {"role": "authenticated", "sub": actor_id, "session_id": session_id}
                cursor.execute("SELECT set_config('request.jwt.claims', %s, true)", (json.dumps(claims),))
                cursor.execute("SELECT public.global_approval_save(%s::jsonb,'save',%s,%s::jsonb)", (draft, reason, draft))
                return "saved"
        except psycopg2.errors.InsufficientPrivilege:
            return "denied"

    def fixture_id(key):
        return str(uuid.UUID(hashlib.md5(key.encode(), usedforsecurity=False).hexdigest()))

    actor_id = fixture_id("actor1")
    session_id = fixture_id("session1")
    reason = "Concurrent " + case + " revocation"
    updates = {
        "role": ("UPDATE public.user_roles SET is_active=%s WHERE id=1", False, True),
        "session": ("UPDATE auth.sessions SET not_after=%s WHERE id='" + session_id + "'", "2000-01-01", None),
        "account": ("UPDATE auth.users SET banned_until=%s WHERE id='" + actor_id + "'", "2100-01-01", None),
    }
    statement, disable, restore = updates[case]
    try:
        with lock.cursor() as locker, revoke.cursor() as observer, ThreadPoolExecutor(max_workers=1) as pool:
            locker.execute("SELECT definition::text FROM erp_private.global_approval_policies WHERE policy_id=%s AND version=1 FOR UPDATE", (target,))
            draft = locker.fetchone()[0]
            future = pool.submit(attempt_save)
            try:
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    observer.execute("SELECT %s = ANY(pg_blocking_pids(%s))", (lock.get_backend_pid(), author.get_backend_pid()))
                    if observer.fetchone()[0]:
                        break
                    time.sleep(0.02)
                else:
                    raise RuntimeError("Writer did not wait for the locked policy")
                observer.execute("SET lock_timeout='300ms'")
                try:
                    observer.execute(statement, (disable,))
                    assert observer.rowcount == 1
                    revoked = True
                except psycopg2.errors.LockNotAvailable:
                    revoked = False
            finally:
                lock.rollback()
            outcome = future.result(timeout=8)
            if revoked:
                observer.execute(statement, (restore,))
            observer.execute("SELECT count(*) FROM erp_private.global_approval_events WHERE reason=%s", (reason,))
            events = observer.fetchone()[0]
            if revoked:
                assert (outcome, events) == ("denied", 0), f"{case} was revoked before a successful policy write"
            else:
                assert (outcome, events) == ("saved", 1), "Serialized writer must have one event"
            print(case, "revoked before denial" if revoked else "serialized before revocation")
    finally:
        for connection in (author, lock, revoke):
            connection.close()


if __name__ == "__main__":
    main()
