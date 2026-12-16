"""Exercise the exact continuous outbox migration on disposable PostgreSQL."""
import uuid
from pathlib import Path

from native_pg_fallback import NativePgDockerShim


ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase/migrations"
FIXTURES = Path(__file__).parent


def run():
    name = "continuous-notification-" + uuid.uuid4().hex[:8]
    with NativePgDockerShim(label="continuous-notification") as shim:
        shim.run(["docker", "run", "--name", name])

        def sql(query):
            result = shim.run(
                ["docker", "exec", name, "psql", "-qAtX", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"],
                input=query, capture_output=True, text=True,
            )
            if result.returncode:
                raise RuntimeError(result.stderr[:2500])
            return result.stdout.strip()

        def apply(migration):
            sql(next(MIGRATIONS.glob("*_" + migration + ".sql")).read_text(encoding="utf-8-sig"))

        for fixture in ("chat_fixture.sql", "notifications_fixture.sql"):
            sql((FIXTURES / fixture).read_text(encoding="utf-8-sig"))
        sql("drop table erp_private.ptt_phones;")
        for migration in (
            "erp_communications_chat_v1", "erp_communication_budget_v1", "erp_ptt_control_v1",
            "erp_ptt_recordings_v1", "erp_communications_notifications_v1", "erp_ptt_sos_v1",
            "erp_comm_pilot_baseline_retention", "erp_comm_pilot_host_window",
            "erp_comm_signed_notification_ticks", "erp_comm_host_permit_admission_recheck",
            "erp_comm_owner_notification_device", "erp_comm_manual_cost_authority",
        ):
            apply(migration)

        before = sql("select jobname||':'||active from cron.job order by jobname")
        apply("erp_comm_continuous_notifications")
        assert before == sql("select jobname||':'||active from cron.job order by jobname")
        sql((FIXTURES / "continuous_notifications_native.sql").read_text(encoding="utf-8-sig"))
        print("Continuous chat and SOS Firebase outbox, pause, lease, deadline, opt-out and F10 isolation checks passed")


if __name__ == "__main__":
    run()
