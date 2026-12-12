import { permissionModuleGroup } from "./permission-taxonomy";

/** Read-only crosswalk for a single module of a single saved role. Never use
 * these display hints to apply grants, modify a draft or authorize an action. */
export const permissionPresets = [
  { id: "none", label: "None" },
  { id: "viewer", label: "Viewer" },
  { id: "user", label: "User" },
  { id: "manager", label: "Manager" },
  { id: "admin", label: "Administrator" },
] as const;

type PreviewRow = {
  id: number;
  permission_code: string;
  permission_name: string;
  module_code: string;
  administrator_scope: string | null;
  is_active: boolean;
  assigned: boolean;
  inherited: boolean;
  lock: string | null;
};

type Family = "V" | "U" | "M" | "A" | "S";

// Appendix B is a candidate crosswalk. Only explicitly listed branch codes
// are compared. Preserve custom, self/team, higher-scope and high-impact grants.
const crosswalk: readonly [string, Family, string[]][] = [
  ["branches", "V", ["branches.view"]],
  ["branches", "A", ["branches.manage"]],
  ["common_md", "V", ["common_md.branches.view", "common_md.departments.view", "common_md.work_sites.view"]],
  ["common_md", "A", ["common_md.branches.manage", "common_md.departments.manage", "common_md.work_sites.manage"]],
  ["dashboard", "V", ["dashboard.view"]],
  ["dms", "V", ["dms.view", "dms.documents.view", "dms.documents.preview", "dms.expiry.view", "dms.renewals.view", "dms.notifications.view", "dms.review_queue.view", "dms.validation.view", "dms.entity_matching.view", "dms.approvals.view", "dms.approvals.history.view"]],
  ["dms", "U", ["dms.documents.upload", "dms.documents.edit"]],
  ["dms", "M", ["dms.validation.review", "dms.entity_matching.review"]],
  ["dms", "A", ["dms.expiry.manage", "dms.renewals.manage", "dms.notifications.manage", "dms.review_queue.manage"]],
  ["dms", "S", ["dms.documents.view.internal", "dms.documents.view.company", "dms.documents.view.hr", "dms.documents.view.finance", "dms.documents.view.legal", "dms.documents.view.executive"]],
  ["finance", "S", ["finance.view"]],
  ["fleet", "V", ["fleet.view"]],
  ["hr", "V", ["hr.view", "hr.employees.view", "hr.employee_profile.view", "hr.compliance.view", "hr.attendance.view", "hr.leave.view", "hr.dashboard.view"]],
  ["hr", "U", ["hr.employees.create", "hr.employees.update"]],
  ["hr", "A", ["hr.employee_profile.manage", "hr.compliance.manage", "hr.attendance.manage", "hr.leave.manage"]],
  ["hr", "S", ["hr.payroll.view.self", "hr.payroll.view.team", "hr.medical.view.self", "hr.medical.view.team", "hr.banking.view", "hr.banking.manage", "hr.banking.view.self", "hr.banking.view.team", "hr.confidential.view", "hr.confidential.manage", "hr.confidential.view.self", "hr.confidential.view.team", "hr.medical.view", "hr.medical.manage", "hr.payroll.view", "hr.payroll.manage"]],
  ["hse", "V", ["hse.view"]],
  ["inventory", "V", ["inventory.view"]],
  ["master_data", "S", ["master_data.finance_basics.view", "master_data.finance_basics.manage", "master_data.finance_basics.export", "master_data.finance_basics.audit_view", "master_data.parties.manage_bank_details", "master_data.parties.view_bank_details", "master_data.parties.verify_bank_details"]],
  ["notifications", "V", ["notifications.view"]],
  ["notifications", "U", ["notifications.dismiss"]],
  ["operations", "V", ["operations.view"]],
  ["outputs", "V", ["outputs.ops.view"]],
  ["procurement", "V", ["procurement.view"]],
  ["rental", "V", ["rental.view"]],
  ["reports", "V", ["reports.view", "reports.history.view"]],
  ["reports", "U", ["reports.run"]],
  ["reports", "S", ["reports.sensitive_fields.use", "reports.sensitive_fields.approve"]],
  ["workshop", "V", ["workshop.view"]],
];

const byCode = new Map<string, { module: string; family: Family }>();
for (const [module, family, codes] of crosswalk) {
  for (const code of codes) byCode.set(code, { module, family });
}

/** Inspection only. These candidates are never part of an automatic draft. */
export function moduleReviewCandidate(code: string, moduleCode: string, action: string | null) {
  const entry = byCode.get(code);
  if (entry?.module !== moduleCode) return null;
  if (entry.family === "M" && action === "review") return "manager";
  if (entry.family === "A" && action === "manage") return "admin";
  return null;
}

export function previewPermissionPreset(id: string, rows: readonly PreviewRow[]) {
  const counts = { added: 0, removed: 0, unchanged: 0, excluded: 0 };
  const valid = permissionPresets.some(preset => preset.id === id);
  const modules = new Set(rows.map(row => permissionModuleGroup(row.module_code)));
  const ambiguous = modules.size !== 1 ||
    new Set(rows.map(row => row.id)).size !== rows.length ||
    new Set(rows.map(row => row.permission_code)).size !== rows.length;
  const items = rows.map(row => {
    const code = row.permission_code;
    const label = row.permission_name;
    const entry = byCode.get(code);
    const exclude = (status: string) => {
      counts.excluded++;
      return { code, label, status };
    };
    if (!valid || ambiguous || !Number.isSafeInteger(row.id) || row.id <= 0 ||
        row.is_active !== true || typeof row.assigned !== "boolean") return exclude("Unavailable");
    if (row.administrator_scope === "held") return exclude("Held · explicit access only");
    if (entry?.family === "S") return exclude("Sensitive · separate decision");
    if (row.inherited !== false) return exclude("Inherited · protected");
    if (row.lock !== null) return exclude("Locked · protected");
    if (!entry || !modules.has(entry.module) || row.administrator_scope !== "branch") {
      return exclude("Separate decision");
    }
    // Admin configures the module. It does not implicitly receive decisions
    // from the Manager preset. None affects only eligible items in this preview.
    const selected = (entry.family === "V" && id !== "none") ||
      (entry.family === "U" && ["user", "manager", "admin"].includes(id)) ||
      (entry.family === "M" && id === "manager") ||
      (entry.family === "A" && id === "admin");
    if (row.assigned === selected) {
      counts.unchanged++;
      return { code, label, status: selected ? "Keep assigned" : "Keep unassigned" };
    }
    if (selected) counts.added++;
    else counts.removed++;
    return { code, label, status: selected ? "Would add" : "Would remove" };
  });
  return { items, counts };
}
