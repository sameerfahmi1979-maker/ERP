"""Run the four-agent migrations and SQL tests in the repository's owned PG17.10 lab."""

import hashlib
import sys
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "tests" / "communications"))
from native_pg_fallback import NativePgDockerShim


def migration(suffix):
    paths = list((ROOT / "supabase" / "migrations").glob(f"*_{suffix}.sql"))
    if len(paths) != 1 or paths[0].stat().st_size == 0:
        raise RuntimeError(f"Expected exactly one populated migration for {suffix}")
    return paths[0]


def main():
    control = migration("dms_four_agent_controls")
    queue = migration("dms_four_agent_queue")
    fill = migration("dms_four_fenced_native_fill")
    if not control.name < queue.name < fill.name:
        raise RuntimeError("Expected control, queue, then native Fill migrations")
    monitor = migration("dms_agent_monitor_authorized_scope")
    schedule = migration("global_dms_worker_schedule")
    migration_paths = (control, queue, fill, monitor, schedule)
    checksums = [hashlib.sha256(path.read_bytes()).hexdigest() for path in migration_paths]

    name = "dms-four-agent-native"
    database = "dms_four_agents_test"
    with NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])

        def psql(db, *args):
            result = pg.run(
                ["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                 "-U", "postgres", "-d", db, *args],
                capture_output=True,
                text=True,
                timeout=45,
            )
            for line in result.stdout.splitlines():
                if line.startswith("Checking "):
                    print(line, flush=True)
            if result.stderr:
                print(result.stderr, file=sys.stderr, end="", flush=True)
            result.check_returncode()

        psql("postgres", "-c", f"CREATE DATABASE {database} TEMPLATE template0")
        psql(database, "-f", str(HERE / "dms-four-fixture.sql"))
        for path, checksum in zip(migration_paths, checksums):
            print(f"Applying {path.name} with SHA-256 {checksum}", flush=True)
            psql(database, "-f", str(path))
        psql(database, "-f", str(HERE / "global-dms-worker-schedule.native.sql"))
        psql(database, "-f", str(HERE / "dms-four-checks.sql"))
        if [hashlib.sha256(path.read_bytes()).hexdigest() for path in migration_paths] != checksums:
            raise RuntimeError("A migration changed while the native test was running")
        print("Four-agent native SQL assertions passed", flush=True)


if __name__ == "__main__":
    main()
