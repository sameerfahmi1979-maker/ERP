"""Run the policy fixture and real revocation race solely in a disposable PG17 cluster."""
from pathlib import Path
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import sys

ROOT = Path(__file__).resolve().parents[3]
BIN = Path(os.getenv("PG_BIN",r"C:\Program Files\PostgreSQL\17\bin"))
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def test_cluster():
    password = secrets.token_urlsafe(30)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="approval-test-", dir=os.getenv("APPROVAL_TEST_TEMP")) as folder:
        temp = Path(folder)
        data = temp / "pg"
        pw = temp / "temp_pass"
        pw.write_text(password, encoding="ascii")
        env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        env.update(PGUSER="fixture", PGPASSWORD=password, PGHOST="127.0.0.1",
                   PGPORT=str(port), PGDATABASE="postgres")

        def run(name, *args):
            command = str(BIN / name) if BIN.is_dir() else shutil.which(name)
            subprocess.run([command, *args], env=env, check=True, cwd=ROOT,
                           creationflags=HIDDEN, stdout=subprocess.DEVNULL)

        run("initdb", "-D", data, "-U", "fixture", "--pwfile", pw, "-A", "scram-sha-256", "--encoding=UTF8", "--no-locale")
        pw.unlink()
        run("pg_ctl", "-D", data, "-l", temp / "pg.log", "-o",
            f"-h 127.0.0.1 -p {port} -c shared_buffers=16MB", "-w", "start")
        try:
            psql = str(BIN / "psql") if BIN.is_dir() else shutil.which("psql")
            proof = subprocess.run([sys.executable, "-B", Path(__file__).with_name("global_approval_policy_race.py"), psql],
                           env=env, check=True, cwd=ROOT, creationflags=HIDDEN, stdout=subprocess.PIPE, text=True)
            assert len(proof.stdout.strip().splitlines()) >= 3
            print(proof.stdout.strip())
        finally:
            run("pg_ctl", "-D", data, "-w", "stop", "-m", "fast")


if __name__ == "__main__":
    test_cluster()
