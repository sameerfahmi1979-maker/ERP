"use server";

import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import { canUseApplication, hasPermissionInScope } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";
import { isDmsFourCompanyScopeEnabled } from "@/server/dms-four-company-scope";
import {
  AGENT_CONTROL_STAGES,
  AGENT_CONTROL_VIEW_PERMISSIONS,
  AGENT_OPERATE_PERMISSION,
  AGENT_SCHEDULE_PERMISSION,
  agentScopeSchema,
  controlRequestSchema,
  controlResponseSchema,
  controlStateSchema,
  type AgentControlResult,
  type AgentControlState,
} from "@/lib/ai-agent-center/controls";

function canManageAgent(
  context: AuthContext, permission: string, companyId: number, branchId: number | null,
) {
  if (branchId !== null) return hasPermissionInScope(context, permission, companyId, branchId);
  return canUseApplication(context) && !!context.roleAssignments?.some(assignment =>
    assignment.ownerCompanyId === companyId && assignment.branchId === null &&
    assignment.permissionCodes.includes(permission));
}

export async function inspectAgentControl(input: unknown): Promise<AgentControlState | null> {
  if (process.env.DMS_AGENT_CENTER_CONTROL_API_ENABLED !== "true") return null;
  const parsed = agentScopeSchema.safeParse(input);
  if (!parsed.success) return null;
  const { companyId, branchId, agent } = parsed.data;
  if (branchId === null && !isDmsFourCompanyScopeEnabled(companyId)) return null;
  const context = await getAuthContext();
  if (!AGENT_CONTROL_VIEW_PERMISSIONS.some(permission => hasPermissionInScope(context, permission, companyId, branchId))) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("dms_pipeline_agent_control", {
    p_company: companyId, p_branch: branchId, p_stage: AGENT_CONTROL_STAGES[agent], p_action: "inspect",
    p_expected_version: null, p_request: null, p_reason: null,
  });
  const result = controlStateSchema.safeParse(data);
  return !error && result.success ? result.data : null;
}

export async function changeAgentControl(input: unknown): Promise<AgentControlResult> {
  if (process.env.DMS_AGENT_CENTER_CONTROL_API_ENABLED !== "true") return { ok: false, reason: "unavailable" };
  const parsed = controlRequestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const { companyId, branchId, agent, action, expectedRevision, requestId, reason } = parsed.data;
  if (branchId === null && !isDmsFourCompanyScopeEnabled(companyId)) return { ok: false, reason: "unavailable" };
  const context = await getAuthContext();
  const permission = action === "configure" ? AGENT_SCHEDULE_PERMISSION : AGENT_OPERATE_PERMISSION;
  if (!canManageAgent(context, permission, companyId, branchId)) return { ok: false, reason: "denied" };

  const supabase = await createClient();
  const schedule = parsed.data.action === "configure" ? {
    p_mode: parsed.data.mode,
    p_interval_minutes: parsed.data.intervalMinutes,
    p_time_zone: parsed.data.timeZone,
    p_max_concurrency: parsed.data.maxConcurrency,
    p_batch_limit: parsed.data.batchLimit,
    p_daily_time: parsed.data.dailyTime ?? null,
    p_window_start: parsed.data.windowStart ?? null,
    p_window_end: parsed.data.windowEnd ?? null,
  } : {};
  const { data, error } = await supabase.rpc("dms_pipeline_agent_control", {
    p_company: companyId, p_branch: branchId, p_stage: AGENT_CONTROL_STAGES[agent], p_action: action,
    p_expected_version: expectedRevision, p_request: requestId, p_reason: reason,
    ...schedule,
  });
  const result = controlResponseSchema.safeParse(data);
  if (!error && result.success && result.data.receipt.requestId === requestId.toLowerCase()) {
    return { ok: true, ...result.data };
  }
  if (error?.code === "42501") return { ok: false, reason: "denied" };
  if (error?.code === "22023") return { ok: false, reason: "invalid" };
  if (error && ["40001", "23505", "55000"].includes(error.code)) return { ok: false, reason: "conflict" };
  if (error && ["42883", "PGRST202"].includes(error.code)) return { ok: false, reason: "unavailable" };
  return { ok: false, reason: "unconfirmed" };
}
