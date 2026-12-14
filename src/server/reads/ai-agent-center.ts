import "server-only";
import { createClient } from "@/lib/supabase/server";
import { hasPermission, hasPermissionInScope } from "@/lib/rbac/scope";
import {
  AGENT_CENTER_PERMISSIONS,
  agentCenterQuerySchema,
  agentCenterSnapshotSchema,
  rootInventorySchema,
  type AgentCenterSnapshot,
} from "@/lib/ai-agent-center/contracts";
import { agentCenterMonitorSchema } from "@/lib/ai-agent-center/monitor";
import { getReadAuthContext } from "./read-context";

type ReadResult = { success: true; data: AgentCenterSnapshot } | { success: false; error: string };

export async function readAgentCenterSnapshot(input: unknown): Promise<ReadResult> {
  const result = agentCenterQuerySchema.safeParse(input);
  if (!result.success) return { success: false, error: "Invalid agent center criteria" };

  const context = await getReadAuthContext();
  if (!AGENT_CENTER_PERMISSIONS.some(permission => hasPermission(context, permission))) {
    return { success: false, error: "Permission denied" };
  }

  const query = result.data;
  const canViewScope = (companyId: number, branchId: number | null) =>
    AGENT_CENTER_PERMISSIONS.some(permission => hasPermissionInScope(context, permission, companyId, branchId));

  if (query.companyOnly && (query.companyId === undefined || !canViewScope(query.companyId, null))) {
    return { success: false, error: "Permission denied" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("dms_agent_center_read", {
    p_company: query.companyId ?? null,
    p_branch: query.branchId ?? null,
    p_search: query.search,
    p_outcome: query.outcome,
    p_case: query.caseId,
    p_offset: query.offset,
  });
  if (error?.code === "42501") return { success: false, error: "Permission denied" };

  const snapshot = agentCenterSnapshotSchema.safeParse(data);
  if (error || !snapshot.success) return { success: false, error: "Agent center records are unavailable." };

  const { companyId, branchId } = snapshot.data.scope;
  if ((query.companyId !== undefined && companyId !== query.companyId) ||
    (query.branchId !== undefined && branchId !== query.branchId)) {
    return { success: false, error: "Permission denied" };
  }
  // Aggregate reads may cover only the branches assigned to the caller. Check
  // the confirmed company even when the legacy monitor overload is missing.
  const canViewConfirmedScope = canViewScope(companyId, branchId) ||
    (branchId === null && !query.companyOnly && snapshot.data.choices.some(company =>
      company.id === companyId && company.branches.some(branch => canViewScope(companyId, branch.id))));
  if (!canViewConfirmedScope) {
    return { success: false, error: "Permission denied" };
  }

  const monitorArgs = {
    p_company: companyId,
    p_branch: branchId,
    p_search: query.search,
    p_outcome: query.monitorOutcome,
    p_case: query.caseId,
    p_offset: query.offset,
  };
  let monitor = await supabase.rpc("dms_agent_center_monitor", {
    ...monitorArgs,
    p_company_only: query.companyOnly,
    p_activity: true,
    p_business: true,
  });
  if (monitor.error?.code === "PGRST202") {
    monitor = await supabase.rpc("dms_agent_center_monitor", {
      ...monitorArgs, p_company_only: query.companyOnly, p_activity: true,
    });
  }
  // Degrade only for a missing overload. A denied or malformed read must stay denied.
  if (monitor.error?.code === "PGRST202") {
    monitor = await supabase.rpc("dms_agent_center_monitor", { ...monitorArgs, p_company_only: query.companyOnly });
  }
  if (monitor.error?.code === "PGRST202" && branchId !== null) {
    monitor = await supabase.rpc("dms_agent_center_monitor", monitorArgs);
  }
  if (monitor.error?.code === "42501") return { success: false, error: "Permission denied" };
  // The legacy Workflow Map remains available during additive schema rollout.
  if (monitor.error?.code === "PGRST202" && !query.companyOnly) return { success: true, data: snapshot.data };

  const telemetry = agentCenterMonitorSchema.safeParse(monitor.data);
  if (monitor.error || !telemetry.success || (branchId === null && !telemetry.data.scopeCoverage)) {
    return { success: false, error: "Agent center records are unavailable." };
  }
  if (telemetry.data.scopeRuntimes?.some(scope =>
    !canViewScope(companyId, scope.branchId)
      || ((query.companyOnly || branchId !== null) && scope.branchId !== branchId)
  )) {
    return { success: false, error: "Permission denied" };
  }

  const companyControlsEnabled = query.companyOnly
    && process.env.DMS_AGENT_CENTER_CONTROL_API_ENABLED === "true"
    && process.env.DMS_FOUR_WORKER_COMPANY_SCOPE_ENABLED === "1"
    && process.env.DMS_FOUR_WORKER_COMPANY_SCOPE_ID === String(companyId);
  const monitorData = {
    ...telemetry.data,
    canControl: (branchId !== null || companyControlsEnabled) && telemetry.data.canControl,
  };
  if (!query.companyOnly) {
    // A company inventory may exist without a company-level worker or pipeline case.
    return { success: true, data: {
      ...snapshot.data, monitor: monitorData, canViewCompanyScope: canViewScope(companyId, null),
    } };
  }

  let rootInventory: AgentCenterSnapshot["rootInventory"] = null;
  if (!query.caseId) {
    try {
      const dashboard = await supabase.rpc("dms_hr_inventory_dashboard", { p_company: companyId })
        .retry(false).abortSignal(AbortSignal.timeout(2500));
      if (dashboard.error?.code === "42501") return { success: false, error: "Permission denied" };
      if (!dashboard.error) {
        const inventory = rootInventorySchema.safeParse(dashboard.data);
        if (inventory.success) rootInventory = inventory.data;
      }
    } catch {
      // Keep the authorized monitor available when the independent inventory read fails.
    }
  }

  // The legacy map RPC has no exact company-only selector. Keep its aggregate
  // cases and source heartbeat out of an explicitly company-only response.
  return {
    success: true,
    data: {
      scope: { ...snapshot.data.scope, branch: "Company only", companyOnly: true },
      choices: snapshot.data.choices,
      totals: { filed: null, duplicate: null, review: null, failed: null },
      cases: [],
      selectedCase: null,
      attention: null,
      checkpoint: null,
      laneActivity: { intakeRunning: false, extractionRunning: false, reviewWaiting: false },
      intakeProgress: null,
      confirmedAt: monitorData.confirmedAt,
      hasMore: false,
      monitor: monitorData,
      rootInventory,
    },
  };
}
