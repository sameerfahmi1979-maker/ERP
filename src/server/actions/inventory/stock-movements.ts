"use server";

import type { OperationsCommandResult } from "@/lib/operations/command-result";
import { refreshOperationsPaths } from "@/server/operations/revalidate-command-paths";
import { z } from "zod";
import { canUseApplication, getAuthContext } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { fleetId } from "@/lib/fleet/asset-contract";
import { fuelAssetList, fuelWorkspace, stockMovement, supplyActionQueue, supplyActionQueueKinds, supplyActionQueuePage,
  supplyActionQueueSearch, supplyActionReceipt, supplyBranchList, supplyReceiptHistory, supplyReceiptHistoryPageSize,
  supplyRequest, supplyWorkspace, workspaceKinds } from "@/lib/supply/contracts";

const command = { setup: "t11_supply_setup", stock: "t11_stock_command",
  purchase: "t11_purchase_command", fuel: "t11_fuel_command" } as const;

function supplyFailure(family: keyof typeof command, code: string, message: string) {
  if (family === "purchase" && code === "PT409") {
    switch (message) {
      case "missing_material_fact":
      case "Commitment review requires a priced basis and a completed policy decision":
        return "This purchase is on hold. Obtain pricing and the required policy decision before making a financial commitment.";
      case "Independent pending review required":
        return "Choose a pending purchase line prepared by another person.";
      case "Choose your uncorrected returned purchase line":
        return "Select one of your returned lines that still needs correction.";
      case "This purchase line is closed":
      case "Purchase line unavailable":
        return "This purchase line is unavailable. Refresh the queue and select a pending line.";
    }
  }
  if (code === "42501") return "Check your permission for this action in the selected branch.";
  if (code === "22023") return "Check the selected record, quantities and required references.";
  if (code === "PT409" || code === "P0409") return "Refresh the workspace and check the current record and previous decisions before saving.";
  return null;
}

async function read<T>(rpc: string, args: Record<string, unknown>, contract: z.ZodType<T>) {
  try {
    if (!canUseApplication(await getAuthContext())) return null;
    const { data, error } = await (await createClient()).rpc(rpc, args, { get: true });
    if (error) {
      logger.warn("Supply read failed", { rpc, code: error.code });
      return null;
    }
    const parsed = contract.safeParse(data);
    if (!parsed.success && data !== null) logger.warn("Supply response validation failed", { rpc });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listSupplyBranches(workspace: "inventory" | "procurement") {
  if (!workspaceKinds.safeParse(workspace).success) return null;
  return read("t11_supply_branches", { p_workspace: workspace }, supplyBranchList);
}
export async function getSupplyWorkspace(branch: number, workspace: "inventory" | "procurement") {
  if (!fleetId.safeParse(branch).success || !workspaceKinds.safeParse(workspace).success) return null;
  if (workspace === "procurement") {
    const data = await read("t11_procurement_workspace", { p_branch: branch }, supplyWorkspace);
    return data?.branch === branch && data.receipt_choices ? data : null;
  }
  const data = await read("t11_supply_workspace", { p_branch: branch, p_workspace: workspace }, supplyWorkspace);
  return data?.branch === branch ? data : null;
}

export async function getSupplyReceiptHistory(branch: number, page: number) {
  if (!fleetId.safeParse(branch).success || !supplyActionQueuePage.safeParse(page).success) return null;
  const result = await read("t11_procurement_receipt_history", {
    p_branch: branch, p_page: page, p_page_size: supplyReceiptHistoryPageSize,
  }, supplyReceiptHistory);
  return result?.branch === branch && result.page === page && result.pageSize === supplyReceiptHistoryPageSize ? result : null;
}
export async function getSupplyActionQueue(branch: number, queue: z.infer<typeof supplyActionQueueKinds>, query: string, page: number) {
  const search = supplyActionQueueSearch.safeParse(query);
  if (!fleetId.safeParse(branch).success || !supplyActionQueueKinds.safeParse(queue).success ||
      !search.success || !supplyActionQueuePage.safeParse(page).success) return null;
  const pageSize = 25;
  const purchasing = queue === "purchase-approval" || queue === "purchase-correction";
  const result = await read(purchasing ? "t11_purchase_review_queue" : "fa03_supply_action_queue", {
    p_branch: branch, p_queue: queue, p_search: search.data, p_page: page, p_page_size: pageSize,
  }, supplyActionQueue);
  if (!result || result.queue !== queue || result.page !== page || result.pageSize !== pageSize ||
      result.rows.length > pageSize) return null;
  if (purchasing && (result.rows.length !== Math.min(pageSize, Math.max(0, result.totalCount - (page - 1) * pageSize))
    || result.rows.some((row, i) => i > 0 && row.id <= result.rows[i - 1].id))) return null;
  return result;
}
export async function getSupplyMovement(movement: number) {
  if (!fleetId.safeParse(movement).success) return null;
  return read("t11_movement_receipt", { p_movement: movement }, stockMovement);
}
export async function listFuelAssets() {
  return read("t11_fuel_workspace", {}, fuelAssetList);
}
export async function readFuelAsset(asset: number) {
  if (!fleetId.safeParse(asset).success) return null;
  return read("t11_fuel_workspace", { p_asset: asset }, fuelWorkspace);
}

export async function saveSupplyAction(request: unknown): Promise<OperationsCommandResult<z.infer<typeof supplyActionReceipt>>> {
  const validity = supplyRequest.safeParse(request);
  if (!validity.success) return { ok: false, uncertain: false, error: "Check the fields before saving." };
  let dispatched = false;
  try {
    if (!canUseApplication(await getAuthContext())) return { ok: false, uncertain: false, error: "Sign in again to continue." };
    const { nonce, parent, family, action, data } = validity.data;
    if (family === "stock" && action === "decide" && data.post !== undefined && data.post !== false) {
      return { ok: false, uncertain: false, error: "Review the adjustment first. Post an approved adjustment separately." };
    }
    const args = { p_operation: nonce, p_action: action, p_data: data,
      ...(family === "fuel" ? { p_asset: parent } : { p_branch: parent }) };
    const client = await createClient();
    dispatched = true;
    const rpc = family === "purchase" && (action === "review" || action === "correct")
      ? "t11_purchase_review" : command[family];
    const { data: raw, error } = await client.rpc(rpc, args);
    if (error) {
      logger.warn("Supply action failed", { family, action, code: error.code });
      const expected = supplyFailure(family, error.code, error.message);
      if (expected) return { ok: false, uncertain: false, error: expected };
      const validation = ["23505", "23514", "23502", "22P02", "22003", "22007", "22008"].includes(error.code);
      return { ok: false, uncertain: !validation, error:
        validation ? "Check for invalid fields or an existing reference." : "The save could not be confirmed. Retry with the same details." };
    }
    const result = supplyActionReceipt.safeParse(raw);
    if (!result.success ||
        (family === "purchase" && action === "review" && result.data.id !== data.purchase) ||
        (family === "stock" && (action === "decide" || action === "post") &&
          (result.data.id !== data.review || result.data.posted !== (action === "post") ||
            result.data.decision !== (action === "post" ? "approved" : data.outcome) ||
            (action === "decide" && result.data.movement != null)))) {
      return { ok: false, uncertain: true, error: "The save could not be confirmed. Retry with the same details." };
    }
    const job = fleetId.safeParse(data.job);
    const refresh = refreshOperationsPaths({
      kind: "supply", ...(family === "stock" || family === "purchase" ? { job: job.data ?? null } : {}),
    });
    return { ok: true, receipt: result.data, ...refresh };
  } catch {
    return { ok: false, uncertain: dispatched, error: dispatched ? "The save could not be confirmed. Retry with the same details." : "The save could not start. Try again." };
  }
}
