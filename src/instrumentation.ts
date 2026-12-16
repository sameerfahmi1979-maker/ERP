import type { Instrumentation } from "next";
import { reportSafeDiagnostic } from "@/lib/observability/safe-diagnostic";

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startPreparationDispatcher } = await import('@/server/dms-preparation-dispatcher');
    startPreparationDispatcher();
    const { recoverExportSpool } = await import('@/server/communications/export-spool');
    // Existing ERP startup remains available if this separately configured spool is inaccessible.
    void recoverExportSpool().catch(() => {});
    // Optional communications workers must not block ERP startup.
    if (process.env.ERP_COMM_MANUAL_COST_ENABLED === 'true') {
      void import('@/server/communications/chat-stage-cleanup')
        .then(({startContinuousChatStageWorker}) => startContinuousChatStageWorker()).catch(() => {});
      void import('@/server/communications/continuous-notification-worker')
        .then(({startContinuousNotificationWorker}) => startContinuousNotificationWorker()).catch(() => {});
      void import('@/server/communications/ptt-relay')
        .then(({startContinuousPttRelay}) => startContinuousPttRelay()).catch(() => {});
    } else {
      void import('@/server/communications/worker-supervisor')
        .then(({startCommunicationWorkerSupervisors}) => startCommunicationWorkerSupervisors()).catch(() => {});
    }
  }
}

export const onRequestError: Instrumentation.onRequestError = (error, _request, context) => {
  // Framework route template, not the raw URL, headers, cookies or action arguments.
  reportSafeDiagnostic(error, { route: context.routePath, source: "server", build: process.env.NEXT_PUBLIC_ALGT_BUILD_COMMIT, event: "SERVER_REQUEST_ERROR" });
};
