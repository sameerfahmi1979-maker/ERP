import { redirect } from "next/navigation";
import { getAuthContext } from "@/lib/rbac/check";
import { dataQualityPermissions } from "@/lib/ai/common/data-quality/permissions";
import {
  isDataQualityMonitorEnabled,
  getDataQualitySummary,
} from "@/server/actions/ai/common/data-quality";
import { AiDataQualityPageClient } from "@/features/ai/common/data-quality";
import {AiQualityPanel} from '@/features/ai/quality/ai-quality-panel';

export const metadata = {
  title: "AI Data Quality Monitor | ERP",
  description: "Deterministic data quality monitoring for existing ERP scope",
};

export default async function DataQualityPage() {
  const ctx = await getAuthContext();

  const permissions = dataQualityPermissions(ctx);
  if (!permissions.canView) {
    redirect("/access-denied");
  }

  const [isEnabled, summaryResult] = await Promise.all([
    isDataQualityMonitorEnabled(),
    getDataQualitySummary(),
  ]);

  const initialSummary = summaryResult.data ?? null;

  return (
    <><AiQualityPanel/>
      {summaryResult.error && <p role="status" className="text-sm text-muted-foreground">Data quality summary could not be loaded. Reload to try again.</p>}
      <AiDataQualityPageClient
      initialSummary={initialSummary}
      permissions={permissions}
      isEnabled={isEnabled}
    /></>
  );
}
