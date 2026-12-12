"use server";

import type { OperationsCommandResult } from "@/lib/operations/command-result";
import { refreshOperationsPaths } from "@/server/operations/revalidate-command-paths";
import { z } from "zod";
import { fleetId } from "@/lib/fleet/asset-contract";
import { logger } from "@/lib/logger";
import { canUseApplication, getAuthContext } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { workshopAssetList, workshopReferrals, workshopRequest, workshopWorkspace } from "@/lib/workshop/workspace";

const maintenance = new Set(["create", "edit", "activate-reminder", "deactivate-reminder", "record-service", "reading"]);

// SQLSTATE alone cannot distinguish operator guidance from internal database
// diagnostics. Only return exact, reviewed messages from the native commands.
const workshopGuidance = new Set([
  "An operation identifier and active session are required",
  "Operation already used with different input",
  "Select a valid Workshop action",
  "Workshop record unavailable",
  "Workshop action unavailable in this scope",
  "Current operating-scope authority is required to place a new hold",
  "The asset must be active to place a new Workshop hold",
  "Select a finding source and actual occurrence time",
  "Use the current service clock and its existing job before requesting another",
  "Select the clock only for planned service",
  "The custody record does not match the finding",
  "Select a current verified Fleet finding original for this asset",
  "This finding already has a Workshop assessment",
  "A current finding requires an independent Workshop diagnosis",
  "Verified employee custody and its retained evidence are required for an HR referral",
  "Reload the current Workshop job cycle",
  "The job state or independent QC decision is invalid",
  "Enter the actual time in work sequence",
  "Enter a valid AED amount to two decimal places",
  "Use a named Workshop assignee with current employment in this scope and a valid work window",
  "Enter the warranty reference and valid end date",
  "Match a new, current verified returned-equipment original to this job and cycle",
  "This Workshop hold has already changed",
  "Use the current repair decision",
  "Repair authorization unavailable in this scope",
  "An independent manager must review the current repair amount",
  "Authorize the revised estimate or actual repair overrun first",
  "Include the full returned supplier cost in the repair total",
  "An independent reviewer must inspect the completed work",
  "A completed independent inspection and signed return are required",
  "Obtain purchasing approval for the outside cost variance before release",
  "Complete outside custody and record physical return before Workshop QC",
  "An independent Workshop reviewer must release this outside repair",
  "Reconcile recorded signed labour before saving an earlier job finish",
  "Select a valid maintenance action",
  "Fleet maintenance unavailable in this scope",
  "Select an active asset for maintenance",
  "Enter an actual meter reading or explicitly mark it unavailable",
  "Reading conflicts with the retained meter timeline",
  "This meter occurrence or source reference is already recorded",
  "Enter the maintenance clock and documented baseline date",
  "Reload the current maintenance clock",
  "Check the maintenance interval, notice, tolerance, reading age and blocking choice",
  "Use a technically released service job linked to this clock and baseline",
  "Record the valid service-day reading before advancing this clock",
  ...["reason", "reference", "responsibility", "actual work", "warranty", "label"].map(field => `Complete ${field} before saving`),
  ...["value", "baseline value", "interval", "notice", "tolerance", "max age"].flatMap(field =>
    [0, 3].map(places => `Enter ${field} with up to ${places} decimal places`)),
]);

function workshopRejection(code: string, message: string) {
  if (workshopGuidance.has(message)) return message;
  if (code === "42501") return "Workshop access is unavailable. Check your company and branch permissions.";
  if (code === "22023") return "Check the Workshop form values before saving.";
  return "The Workshop action conflicts with the current record. Reload it and review the latest details.";
}

async function read<T>(rpc: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  try {
    if (!canUseApplication(await getAuthContext())) return null;
    const { data, error } = await (await createClient()).rpc(rpc, args, { get: true });
    if (error) {
      logger.warn("Workshop read failed", { rpc, code: error.code });
      return null;
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success && data !== null) logger.warn("Workshop response validation failed", { rpc });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listWorkshopAssets(search: string, before?: number) {
  if (!fleetId.optional().safeParse(before).success) return null;
  return read("t10_workshop_assets", { p_before: before, p_search: search.slice(0, 100) }, workshopAssetList);
}

export async function readWorkshopAsset(asset: number, before?: number) {
  if (!fleetId.safeParse(asset).success || !fleetId.optional().safeParse(before).success) return null;
  return read("t10_workshop_workspace", { p_asset: asset, p_before: before }, workshopWorkspace);
}

export async function readWorkshopReferrals(before?: number) {
  if (!fleetId.optional().safeParse(before).success) return null;
  return read("t10_hr_workshop_referrals", { p_before: before }, workshopReferrals);
}

const workshopReceipt = z.object({
  assessment: fleetId, job: fleetId.nullable(), cycle: fleetId.nullable(), state: z.string().min(1), replayed: z.boolean(),
});
const repairReceipt = workshopReceipt.extend({
  revision: fleetId, authorized: z.enum(["estimate", "overrun"]),
});
const maintenanceReceipt = z.object({
  id: fleetId, clock: fleetId.nullable(), reminder_active: z.boolean().nullable(), replayed: z.boolean(),
});
type Receipt = z.infer<typeof workshopReceipt> | z.infer<typeof maintenanceReceipt>;

export async function saveWorkshopAction(input: unknown): Promise<OperationsCommandResult<Receipt>> {
  const parsed = workshopRequest.safeParse(input);
  if (!parsed.success) return { ok: false, uncertain: false, error: "Check the form before saving." };
  let dispatched = false;
  try {
    if (!canUseApplication(await getAuthContext())) return { ok: false, uncertain: false, error: "Sign in again to continue." };
    const { asset, nonce, action, data } = parsed.data;
    const isMaintenance = maintenance.has(action);
    const rpc = isMaintenance ? "t10_maintenance_command"
      : action === "authorize-repair" ? "t21_authorize_repair" : "t10_workshop_command";
    const client = await createClient();
    dispatched = true;
    const { data: raw, error } = await client.rpc(rpc, { p_operation: nonce, p_asset: asset, p_action: action, p_data: data });
    if (error) {
      logger.warn("Workshop action failed", { action, code: error.code });
      if (["22023", "42501", "PT409", "P0409"].includes(error.code)) {
        return { ok: false, uncertain: false, error: workshopRejection(error.code, error.message) };
      }
      if (["22007", "22008", "22P02", "22003"].includes(error.code)) return { ok: false, uncertain: false, error: "Check the date, quantity or reference." };
      return { ok: false, uncertain: true, error: "The Workshop action could not be confirmed. Retry using the same details." };
    }
    if (action === "authorize-repair") {
      const approval = repairReceipt.safeParse(raw);
      if (!approval.success || approval.data.assessment !== data.assessment || approval.data.job !== data.job ||
          approval.data.revision !== data.revision || approval.data.state !== (approval.data.authorized === "estimate" ? "planned" : "qc")) {
        return { ok: false, uncertain: true, error: "The repair approval could not be confirmed. Retry using the same details." };
      }
    }
    const result = (isMaintenance ? maintenanceReceipt : workshopReceipt).safeParse(raw);
    if (!result.success) return { ok: false, uncertain: true, error: "The Workshop action could not be confirmed. Retry using the same details." };
    const receipt = result.data;
    const refresh = refreshOperationsPaths({
      kind: "workshop", asset, ...("job" in receipt && receipt.job ? { job: receipt.job } : {}),
    });
    return { ok: true, receipt, ...refresh };
  } catch {
    return { ok: false, uncertain: dispatched, error: dispatched ? "The Workshop action could not be confirmed. Retry using the same details." : "The Workshop action could not start. Try again." };
  }
}
