import { assignmentScopeError } from "@/lib/rbac/administrator-policy";
import type { UserRoleAssignment } from "@/types/domain";

/** Display only. A label or a user's home branch can never supply a missing assignment. */
export function assignmentLocation(
  scope: UserRoleAssignment["scope"],
  company?: string | null,
  branch?: string | null,
) {
  if (scope === "global") return "Global System — all companies and branches";
  if (!company) return "Select a company";
  if (scope === "company") return `${company} · All branches`;
  return `${company} / ${branch || "Select a branch"}`;
}

export function assignedLocation(role: UserRoleAssignment) {
  const { role_code, owner_company_id: company, branch_id: branch, scope } = role;
  const issue = assignmentScopeError(role_code, company, branch);
  if (issue) return `Needs scope selection — ${issue}`;
  const expected = branch !== null ? "branch" : company !== null ? "company" : "global";
  if (scope !== expected) return "Check assignment scope";
  return assignmentLocation(scope,
    role.scope_company_name || `Company #${company}`,
    role.scope_branch_name || `Branch #${branch}`,
  );
}

// Display hints for returned grant codes only. Never infer permissions from
// a role name or use these labels to check access or decide approval.
export function sensitiveGrantLabel(code: string): string | undefined {
  if (code === "hr.payroll.wps.download") return "Payroll download";
  if (code.endsWith(".download")) return "Downloads";
  if (code.endsWith(".export")) return "Exports";
  if (code.endsWith(".delete")) return "Deletion";
  if (/^hr\.payroll\./.test(code) || code === "hr.leave.payroll.read") return "Payroll";
  if (/^hr\.exit\.settlement\./.test(code)) return "Final settlement";
  if (code === "finance.view" || /^master_data\.finance_basics\./.test(code)) return "Financial information";
  if (/^hr\.recovery\./.test(code)) return "Fines and recovery";
  if (/^master_data\.parties\.[a-z_]+_bank_details$/.test(code)) return "Party bank details";
  if (/^hr\.medical\./.test(code)) return "Medical";
  if (/^hr\.banking\./.test(code)) return "Banking";
  if (/^hr\.confidential\./.test(code)) return "Confidential HR";
  if (/^dms\.documents\.view\.(company|internal|hr|finance|legal|executive)$/.test(code)) return "Restricted documents";
  if (code === "users.roles.assign" || code === "users.roles.remove") return "Role administration";
  if (code === "reports.sensitive_fields.use" || code === "reports.sensitive_fields.approve") return "Sensitive reports";
}

type RemovalIdentity = Pick<UserRoleAssignment, "user_role_id" | "owner_company_id" | "branch_id" | "assigned_at">;

/** Do not reuse an open confirmation after a refresh changes the selected assignment. */
export function sameRemovalTarget(previous: RemovalIdentity, current: RemovalIdentity) {
  return previous.user_role_id === current.user_role_id &&
    previous.owner_company_id === current.owner_company_id &&
    previous.branch_id === current.branch_id && previous.assigned_at === current.assigned_at;
}
