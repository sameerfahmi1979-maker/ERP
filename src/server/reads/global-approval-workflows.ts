import "server-only";
import type { AuthContext } from "@/lib/rbac/check";
import { hasAssignmentInScope, hasPermissionInScope } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";
import { canAccessRoute } from "@/lib/rbac/route-access-registry";
import { decisionPermissions, type ApprovalItem } from "@/lib/global-approvals/inbox";
import type { WorkQueuePage, WorkQueueScope } from "@/lib/operations/work-queue-contract";
import { readAllowanceOrder } from "@/server/actions/fleet/trip-allowances";
import { readWorkshopAsset } from "@/server/actions/workshop/workshop";
import { readRecoveryWorkspace } from "@/server/actions/hr/recoveries";
import { readPayrollReview } from "@/server/actions/hr/payroll-approvals";
import { readExitWorkspace } from "@/server/actions/hr/final-settlement";
import { commandOptions } from "@/features/hr/exit-settlement/exit-settlement-contract";

type Row = WorkQueuePage["rows"][number];
export type DecisionKind = keyof typeof decisionPermissions;
const areas: Record<DecisionKind, string> = {
  proof: "Fleet proof", workshop: "Workshop QC", recovery: "Recoveries", payroll: "Payroll", exit: "Exit settlement",
};
const evidence = {
  available: "Evidence available", missing: "Evidence required", restricted: "Restricted evidence", "in-workflow": "In workflow",
};

export function eligibleKinds(ctx: AuthContext, scope: WorkQueueScope) {
  if (!scope.branch) return [];
  return scope.kinds.filter((kind): kind is DecisionKind => Object.hasOwn(decisionPermissions, kind)
    && decisionPermissions[kind as DecisionKind].some(code => hasPermissionInScope(ctx, code, scope.company, scope.branch)));
}

function id(raw: string | null) {
  if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw Error("Invalid workflow reference");
  return Number(raw);
}

function verified<T>(value: T | null): T {
  if (!value) throw Error("Workflow unavailable");
  return value;
}

/** T19 includes observer summaries. Never infer decision authority from the
 * queue, a label, or a global assignment. Load the original workflow again.
 * Only the small worklist projection and the validated local path leave here. */
export async function readWorkflowItem(ctx: AuthContext, scope: WorkQueueScope, row: Row): Promise<ApprovalItem | null> {
  const { company, branch } = scope;
  if (!branch || !eligibleKinds(ctx, scope).some(kind => kind === row.kind)) return null;
  const url = new URL(row.href, "https://erp.invalid");
  if (url.origin !== "https://erp.invalid" || !row.href.startsWith("/") || row.href.startsWith("//")
    || !canAccessRoute(url.pathname, ctx.permissionCodes, false, ctx.globalPermissionCodes)) return null;
  const params = url.searchParams;
  const sameScope = params.get("scope") === company + "." + branch;
  let detail = row.title;
  let href = row.href;
  switch (row.source_type) {
    case "trip-leg": {
      if (row.kind !== "proof" || row.state !== "pending-exception-review"
          || url.pathname !== "/modules/fleet/allowances" || row.evidence !== "available") return null;
      const order = id(params.get("order"));
      if (row.href !== `/modules/fleet/allowances?order=${order}`) return null;
      const review = verified(await readAllowanceOrder(order));
      if (review.id !== order || !review.can_approve) return null;
      const leg = review.legs.find(item => item.id === id(row.source_id));
      if (!leg?.exceptions.some(item => item.state === "pending" && item.can_decide)) return null;
      href += `#trip-leg-${leg.id}`;
      break;
    }
    case "workshop-job": {
      if (row.kind !== "workshop" || row.state !== "qc" || url.pathname !== "/modules/workshop") return null;
      const asset = id(params.get("asset")), before = id(params.get("before"));
      if (row.href !== `/modules/workshop?asset=${asset}&before=${before}`) return null;
      const review = verified(await readWorkshopAsset(asset, before));
      // Only the current cycle exposes JobActions on the native assessment card.
      const job = review.cases.find(finding => finding.id === before - 1 && finding.release)?.jobs[0];
      if (review.asset !== asset || !job || job.id !== id(row.source_id) || job.state !== "qc" || !job.independent_qc) return null;
      href += `#workshop-job-${job.id}`;
      break;
    }
    case "recovery-case": {
      // T19 includes observer rows. Only an ordinary business assignment can
      // qualify, including when its holder also has an administrator role.
      const month = params.get("month");
      if (row.kind !== "recovery" || !["hr-review", "dispute-review", "financial-review"].includes(row.state)
          || !month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)
          || row.href !== `/admin/hr/operations/recoveries?branch=${branch}&month=${month}&case=${row.source_id}`) return null;
      const accounts = row.state === "financial-review";
      const required = accounts ? ["hr.recovery.accounts", "hr.payroll.view"] : ["hr.recovery.review"];
      if (!hasAssignmentInScope(ctx, company, branch, assignment =>
        assignment.ownerCompanyId === company &&
        !["system_admin", "group_admin", "company_admin", "branch_admin"].includes(assignment.roleCode) &&
        required.every(code => assignment.permissionCodes.includes(code)))) return null;
      const record = id(row.source_id);
      const review = verified(await readRecoveryWorkspace(branch, month + "-01", record));
      if (review.case?.id !== record || !(accounts ? review.can_reconcile : review.can_review)) return null;
      const basis = accounts ? review.case.accounts_basis : review.case.hr_basis;
      if (!basis) return null;
      const { data, error } = await (await createClient()).rpc("global_recovery_inbox_authority", {
        p_company: company, p_branch: branch, p_case: record, p_step: row.state, p_basis: basis,
      });
      if (error || typeof data !== "boolean") throw Error("Recovery eligibility unavailable");
      if (!data) return null;
      break;
    }
    case "payroll-review": {
      if (row.kind !== "payroll" || row.state !== "submitted" || !sameScope || params.get("review") !== row.source_id
        || url.pathname !== "/admin/hr/payroll/approvals") return null;
      const result = verified(await readPayrollReview({ company, branch, month: params.get("month") + "-01", review: row.source_id }));
      const review = result.review;
      if (!result.can_approve || review?.id !== row.source_id || review.state !== "submitted"
        || !review.actions.some(action => action === "approve" || action === "reject")) return null;
      detail = row.title + " · Version " + review.number;
      break;
    }
    case "exit-case": {
      if (row.kind !== "exit" || !["submitted", "request-revoke"].includes(row.state) || !sameScope
        || params.get("eos") !== row.source_id || url.pathname !== "/admin/hr/actions/final-settlement") return null;
      const eos = id(row.source_id);
      const review = verified(await readExitWorkspace({ company, branch, eos }));
      const decisions = row.state === "submitted" ? ["approve", "reject"] : ["revoke", "decline-revoke"];
      if (!review.access.approve || review.selected?.id !== eos || !commandOptions(review.selected, review.access).some(option => decisions.includes(option.action))) return null;
      break;
    }
    default: return null;
  }
  return {
    id: row.source_type + "/" + row.source_id, area: areas[row.kind], reference: row.reference,
    title: detail + " · " + row.action, opened: row.opened_on, due: row.due_on,
    overdue: (row.overdue_days ?? 0) > 0, evidence: evidence[row.evidence], target: { kind: "workflow", href },
  };
}
