"""Run the reviewed lifecycle tests on a private, non-networked PostgreSQL 17 cluster.

From the repository root run python tests/remediation/f07/reviewed-lifecycle.py.
Requires PostgreSQL 17 binaries. No existing database, URL or credentials are used.
"""
from pathlib import Path
import os
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
SQL = HERE.parents[2] / "supabase" / "migrations"
BIN = Path(os.environ.get("PG17_BIN", r"C:\Program Files\PostgreSQL\17\bin"))
SCRATCH = Path(r"C:\dev\scratch") if os.name == "nt" else Path(tempfile.gettempdir())


def excerpt(pattern, start, stop):
    source = next(SQL.glob(pattern)).read_text(encoding="utf8")
    index = source.index(start)
    return source[index:source.index(stop, index)]


def run(cluster, database, sql):
    # In single-user -j mode a blank line ends an SQL batch.
    batch = re.sub(r"\n\s*\n", "\n", sql) + "\n\n"
    result = subprocess.run(
        [str(BIN / "postgres"), "--single", "-j", "-D", str(cluster), database],
        input=batch, text=True, encoding="utf8", capture_output=True, check=True,
    )
    # The standalone backend can exit successfully after an SQL error.
    if re.search(r"\b(?:ERROR|FATAL|PANIC):", result.stderr):
        raise RuntimeError(result.stderr[:2500])
    return result.stdout


def main():
    SCRATCH.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="dms-reviewed-", dir=SCRATCH) as directory:
        cluster = Path(directory) / "pg"
        subprocess.run(
            [str(BIN / "initdb"), "-D", str(cluster), "--username=qa_owner",
             "--auth=reject", "--no-locale", "-E", "UTF8", "--no-sync"],
            check=True, stdout=subprocess.DEVNULL,
        )
        db = "qa_dms_r12_lifecycle"
        run(cluster, "postgres", "CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role;")
        run(cluster, "postgres", "CREATE DATABASE qa_dms_r12_lifecycle;")
        run(cluster, db, (HERE / "reviewed-lifecycle.fixture.sql").read_text(encoding="utf8")
            + excerpt("20261017140611*", "CREATE TABLE erp_private.f07_renewal_receipts", "-- Freeze parent")
            + excerpt("20261017140611*", "CREATE OR REPLACE FUNCTION erp_private.f07_complete_renewal", "NOTIFY pgrst")
            + excerpt("20261017142843*", "CREATE TABLE erp_private.f07_archive_provenance",
                      "CREATE FUNCTION erp_private.f07_guard_archive_fields")
            + excerpt("20261017143711*", "CREATE FUNCTION erp_private.f07_review_fingerprint",
                      "CREATE FUNCTION erp_private.f07_workflow_fingerprint")
            + excerpt("20261120193500*", "CREATE OR REPLACE FUNCTION erp_private.f07_renewal_subjects",
                      "CREATE OR REPLACE FUNCTION erp_private.f07_renewal_replacement_eligibility"))
        run(cluster, db, (SQL / "20261211121200_global_dms_reviewed_lifecycle.sql").read_text(encoding="utf8"))
        run(cluster, db, (HERE / "reviewed-lifecycle.native.sql").read_text(encoding="utf8"))
        state = run(cluster, db, """SELECT count(*) AS events,
            (SELECT count(*) FROM public.dms_expiry_reminders WHERE status='pending') AS pending
            FROM public.dms_document_events;""")
        if 'events = "3"' not in state or 'pending = "6"' not in state:
            raise RuntimeError("Unexpected committed event or reminder count")
        print("PASS reviewed lifecycle (synthetic PostgreSQL). 3 events and 6 current reminders.")


if __name__ == "__main__":
    main()
