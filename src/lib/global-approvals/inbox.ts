import type { AuthContext } from "@/lib/rbac/check";
import { hasAssignmentInScope, hasPermission, hasPermissionsInScope, isGlobalAdmin } from "@/lib/rbac/scope";
import { canUseHrChild } from "@/lib/hr/child-authority";
import { canReadDmsApprovals } from "@/lib/reads/dms-approvals-schema";
import type { WorkQueueScope } from "@/lib/operations/work-queue-contract";

export const decisionPermissions = {
  proof: ["fleet.allowance.approve"],
  workshop: ["workshop.jobs.release"],
  recovery: ["hr.recovery.review", "hr.recovery.accounts"],
  payroll: ["hr.payroll.run.approve"],
  exit: ["hr.exit.settlement.approve"],
} as const satisfies Partial<Record<WorkQueueScope["kinds"][number], readonly string[]>>;

export function canViewOperationsReviews(ctx: AuthContext) {
  return Object.values(decisionPermissions).flat().some(code => hasPermission(ctx, code));
}

/** Only expose a native Fleet link when one active business assignment supplies all its permissions. */
export function fleetReviewAccess(ctx: AuthContext) {
  const has = (...codes: string[]) => ctx.roleAssignments?.some(a => a.ownerCompanyId !== null &&
    hasAssignmentInScope(ctx, a.ownerCompanyId, a.branchId, grant =>
      grant === a && codes.every(code => grant.permissionCodes.includes(code)))) ?? false;
  return {
    loans: has("fleet.assets.view", "fleet.custody.approve") || has("fleet.assets.view", "integrated.custody.transfer"),
    dispatch: has("fleet.operations.view", "fleet.operations.approve"),
    rental: has("fleet.operations.view", "fleet.operations.approve", "fleet.operations.commercial"),
  };
}

export function canViewAccessReviews(ctx: AuthContext) {
  return isGlobalAdmin(ctx) || !!ctx.roleAssignments?.some(a => a.ownerCompanyId !== null &&
    ["users.roles.assign", "users.update"].some(code =>
      hasPermissionsInScope(ctx, ["users.view", code], a.ownerCompanyId!, a.branchId)));
}

/** Navigation only. Each case needs its owning workflow's live authorization. */
export function canViewApprovalInbox(ctx: AuthContext) {
  return canReadDmsApprovals(ctx) || canUseHrChild(ctx, "approval") || canViewOperationsReviews(ctx)
    || canUseHrChild(ctx, "leave-request") || canUseHrChild(ctx, "attendance-summary")
    || Object.values(fleetReviewAccess(ctx)).some(Boolean) || canViewAccessReviews(ctx);
}

export type ApprovalItem = {
  id: string;
  area: string;
  reference: string;
  title: string;
  opened: string | null;
  due: string | null;
  overdue: boolean;
  evidence: string;
  target:
    | { kind: "document"; documentId: number; approvalId: number; href: string | null }
    | { kind: "first-leave"; employeeId: number; requestId: number; revision: number; token: string }
    | { kind: "employee"; employeeId: number; requestId: number; revision: number; approve: boolean; reject: boolean }
    | { kind: "time"; recordKind: "leave-request" | "attendance-summary" | "overtime"; employeeId: number; requestId: number; revision: number; approve: boolean; reject: boolean }
    | { kind: "workflow"; href: string };
};

export type InboxWarning = { label: string; href: string; reason: "incomplete" | "unavailable" | "stale" | "denied" };
export type ApprovalInboxResult = { items: ApprovalItem[]; warnings: InboxWarning[] };

export function orderApprovals(items: ApprovalItem[]) {
  return items.sort((a, b) => Number(b.overdue) - Number(a.overdue)
    || (a.due ?? "9999").localeCompare(b.due ?? "9999")
    || (a.opened ?? "9999").localeCompare(b.opened ?? "9999")
    || a.id.localeCompare(b.id));
}
