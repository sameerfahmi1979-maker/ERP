"use server";

import { approvalActions } from "@/lib/global-approvals/registry";
import { compareRoutes, scenarioSchema, simulationNotice } from "@/lib/global-approvals/simulator";
import { readApprovalCoverage } from "@/server/reads/global-approval-simulator";
import { getGlobalApprovalSettings } from "./policies";

/** Rebuild a complete, read-only export from authorized sources, never browser rows. */
export async function exportApprovalSimulation(input: unknown) {
  const parsed = scenarioSchema.safeParse(input);
  if (!parsed.success) return null;
  try {
    const [coverage, settings] = await Promise.all([readApprovalCoverage(true), getGlobalApprovalSettings()]);
    if (coverage.status !== "ok" || !settings) return null;
    const result = compareRoutes(coverage.snapshot, settings.policies, approvalActions, parsed.data);
    if (result.error) return null;
    return {
      purpose: "Synthetic route comparison only. No authorization, approval or filing is implied.",
      limitations: simulationNotice(parsed.data.action),
      asOf: coverage.snapshot.asOf, scenario: parsed.data, comparisons: result.rows,
      dmsCoverage: parsed.data.action === "dms.document.file"
        ? coverage.snapshot.rows.filter(row => !parsed.data.subtype || parsed.data.subtype === row.type) : undefined,
    };
  } catch {
    return null;
  }
}
