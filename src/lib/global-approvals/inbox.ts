import type { AuthContext } from "@/lib/rbac/check";
import { hasPermission } from "@/lib/rbac/scope";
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

/** Navigation only. Each case needs its owning workflow's live authorization. */
export function canViewApprovalInbox(ctx: AuthContext) {
  return canReadDmsApprovals(ctx) || canUseHrChild(ctx, "approval") || canViewOperationsReviews(ctx)
    || canUseHrChild(ctx, "leave-request") || canUseHrChild(ctx, "attendance-summary");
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
