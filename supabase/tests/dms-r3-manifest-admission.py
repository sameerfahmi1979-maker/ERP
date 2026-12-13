"""Run the R3 source-version guard against an isolated four-worker PostgreSQL fixture."""
import hashlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / 'tests' / 'communications'))
import native_pg_fallback as lab


def main(scratch=Path(r'C:\dev')):
    lab.ROOT = scratch
    name = 'dms-r3-manifest'
    database = 'dms_four_agents_test'
    with lab.NativePgDockerShim(label=name) as pg:
        pg.run(['docker', 'run', '--name', name])

        def psql(db, *args):
            result = pg.run(['docker', 'exec', name, 'psql', '-X', '-w', '-qAt',
                '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db, *args],
                capture_output=True, text=True, timeout=45)
            print(result.stdout, result.stderr, flush=True)
            result.check_returncode()

        def migrate(suffix):
            path, = (ROOT / 'supabase' / 'migrations').glob(f'*_{suffix}.sql')
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            print(path.name, digest, flush=True)
            psql(database, '-f', str(path))
            if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                raise RuntimeError('Migration changed during rehearsal')

        psql('postgres', '-c', f'CREATE DATABASE {database} TEMPLATE template0')
        psql(database, '-f', str(HERE / 'dms-four-fixture.sql'))
        for suffix in ('dms_four_agent_controls', 'dms_four_agent_queue', 'dms_four_fenced_native_fill',
                       'dms_agent_monitor_authorized_scope', 'global_dms_worker_schedule',
                       'global_dms_intake_reconciliation', 'dms_r3_manifest_admission'):
            migrate(suffix)
        psql(database, '-f', str(HERE / 'dms-r3-manifest-admission.sql'))
        print('DMS R3 manifest SQL assertions passed')
        migrate('dms_continuous_enrollment')
        psql(database, '-f', str(HERE / 'dms-r3-continuous-enrollment.sql'))
        print('DMS R3 continuous enrollment window SQL assertions passed')
        psql(database, '-f', str(HERE / 'dms-r3-continuous-admission.sql'))
        print('DMS R3 continuous admission SQL assertions passed')
        psql(database, '-f', str(HERE / 'dms-r3-exact-aliases.sql'))
        print('DMS R3 scoped alias and concurrent discovery SQL assertions passed')
        migrate('dms_machine_intake_formats')
        psql(database, '-f', str(HERE / 'dms-r3-machine-intake-formats.sql'))
        print('DMS R3 machine intake format SQL assertions passed')


if __name__ == '__main__':
    main()
