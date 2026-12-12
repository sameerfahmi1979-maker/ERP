import { moduleReviewCandidate, permissionPresets } from "./permission-preset-preview";

export const modulePresetLevels = permissionPresets;

/** Draft proposals for ONE saved role and module. The server must revalidate
 * the normal permission draft. This table is never an authorization source.
 *
 * View = standard reads. Create and Edit independently add their exact verbs
 * to those reads. Full combines standard reads, creates and edits. None drops
 * only that same standard subset. The current catalogue has no non-sensitive
 * standalone approval: Approve must not silently become review, submit or view.
 */
export const moduleAccessLevels = [
  { id: "none", label: "No access (standard only)" },
  { id: "view", label: "View" },
  { id: "create", label: "Create" },
  { id: "edit", label: "Edit" },
  { id: "approve", label: "Approve" },
  { id: "full", label: "Full Control" },
] as const;

export type ModuleAccessRow = Readonly<{
  id: number;
  permission_code: string;
  permission_name: string;
  action_code: string | null;
  module_code: string;
  source_module_code?: string;
  administrator_scope: string | null;
  is_active: boolean;
  assigned: boolean;
  inherited: boolean;
  lock: string | null;
}>;

export type ModuleAccessChange = {
  id: number;
  assigned: boolean;
  expectedAssigned: boolean;
};

type Verb = "view" | "create" | "edit";

// Exact tuples from the administrator register and Appendix B, restricted to
// branch-classified standard operations. New names, changed verbs, actions
// like manage, and self/team variants never enter a preset by pattern matching.
const standard = new Map<string, { module: string; verb: Verb; action: string }>();
function register(module: string, verb: Verb, codes: string[], action: string = verb) {
  for (const code of codes) standard.set(code, { module, verb, action });
}
register("branches", "view", ["branches.view"]);
register("common_md", "view", ["common_md.branches.view", "common_md.departments.view", "common_md.work_sites.view"]);
register("dashboard", "view", ["dashboard.view"]);
register("dms", "view", [
  "dms.view", "dms.documents.view", "dms.documents.preview", "dms.expiry.view", "dms.renewals.view",
  "dms.notifications.view", "dms.review_queue.view", "dms.validation.view", "dms.entity_matching.view",
  "dms.approvals.view", "dms.approvals.history.view",
]);
register("dms", "create", ["dms.documents.upload"]);
register("dms", "edit", ["dms.documents.edit"]);
register("fleet", "view", ["fleet.view"]);
register("hr", "view", [
  "hr.view", "hr.employees.view", "hr.employee_profile.view", "hr.compliance.view",
  "hr.attendance.view", "hr.leave.view", "hr.dashboard.view",
]);
register("hr", "create", ["hr.employees.create"]);
register("hr", "edit", ["hr.employees.update"], "update");
register("hse", "view", ["hse.view"]);
register("inventory", "view", ["inventory.view"]);
register("notifications", "view", ["notifications.view"]);
register("operations", "view", ["operations.view"]);
register("procurement", "view", ["procurement.view"]);
register("rental", "view", ["rental.view"]);
register("reports", "view", ["reports.view", "reports.history.view"]);
register("workshop", "view", ["workshop.view"]);

function editableModule(row: ModuleAccessRow): string | null {
  if (row.is_active !== true || row.inherited !== false || row.lock !== null ||
      row.administrator_scope !== "branch") return null;
  // The navigation group may normalize new module aliases. Never let that
  // grouping stand in for an exact source module supplied by the role reader.
  const source = row.source_module_code === undefined ? row.module_code : row.source_module_code;
  const moduleCode = row.module_code.toLowerCase();
  return typeof source === "string" && source.toLowerCase() === moduleCode ? moduleCode : null;
}

function classify(row: ModuleAccessRow): Verb | null {
  const rule = standard.get(row.permission_code);
  return rule && rule.module === editableModule(row) && rule.action === row.action_code ? rule.verb : null;
}

function exclusion(row: ModuleAccessRow): string {
  if (row.is_active !== true) return "Unavailable";
  if (row.inherited !== false) return "Inherited · protected";
  if (row.lock !== null) return "Locked · protected";
  if (row.administrator_scope === "held") return "Held · explicit access only";
  return "Separate decision";
}

export function moduleAccessPreview(level: string, rows: readonly ModuleAccessRow[]) {
  const counts = { added: 0, removed: 0, unchanged: 0, excluded: 0 };
  const changes: ModuleAccessChange[] = [];
  const ambiguous = !rows.length || rows.some(row => !Number.isSafeInteger(row.id) || row.id < 1 ||
    typeof row.assigned !== "boolean" || typeof row.module_code !== "string" || !row.module_code ||
    typeof row.permission_code !== "string" || !row.permission_code) ||
    new Set(rows.map(row => row.module_code.toLowerCase())).size !== 1 ||
    new Set(rows.map(row => row.id)).size !== rows.length ||
    new Set(rows.map(row => row.permission_code.toLowerCase())).size !== rows.length;
  const verbs = ambiguous ? [] : rows.map(classify);
  const elevated = level === "manager" || level === "admin";
  const reviewItems = ambiguous || !elevated ? [] : rows.flatMap(row => {
    const moduleCode = editableModule(row);
    if (!moduleCode || moduleReviewCandidate(row.permission_code, moduleCode, row.action_code) !== level) return [];
    return [{ id: row.id, code: row.permission_code, label: row.permission_name, assigned: row.assigned }];
  });
  const requiresWrites = level === "user" || elevated;
  let reason: string | null = null;
  if (ambiguous || !(moduleAccessLevels.some(option => option.id === level) ||
      modulePresetLevels.some(option => option.id === level))) {
    reason = "Select one valid module and access level.";
  } else if (level === "approve") {
    reason = "Approval rights require a separate decision.";
  } else if (elevated && !reviewItems.length) {
    reason = "No eligible rights for this level. Review individual permissions.";
  } else if (requiresWrites && (!verbs.includes("create") || !verbs.includes("edit"))) {
    reason = "This preset requires both standard create and edit access. Review individual permissions.";
  } else if (!verbs.some(Boolean)) {
    reason = "No editable standard permissions are available for this module.";
  } else if ((level === "create" || level === "edit") && !verbs.includes(level)) {
    reason = "This module has no editable standard permission for the selected action.";
  } else if (level !== "none" && !verbs.includes("view")) {
    reason = "Standard view access is unavailable. Check the module permissions.";
  }

  const items = rows.map((row, index) => {
    const { id, permission_code: code, permission_name: label } = row;
    const verb = verbs[index];
    if (reason || !verb) {
      counts.excluded++;
      return { id, code, label, status: verb ? "No change" : exclusion(row), proposed: null };
    }
    const proposed = level !== "none" && (requiresWrites || level === "full" || verb === "view" || level === verb);
    let status = proposed ? "Keep assigned" : "Keep unassigned";
    if (proposed === row.assigned) {
      counts.unchanged++;
    } else {
      changes.push({ id, assigned: proposed, expectedAssigned: row.assigned });
      if (proposed) counts.added++;
      else counts.removed++;
      status = proposed ? "Would add" : "Would remove";
    }
    return { id, code, label, status, proposed };
  });
  return { items, counts, changes, reason, reviewItems };
}

/** Exact saved role comparison only. A partial set, a protected grant or any
 * additional exception must never imply an assignment or a higher level. */
export function currentModulePreset(rows: readonly ModuleAccessRow[]): string {
  for (const { id, label } of modulePresetLevels) {
    const preview = moduleAccessPreview(id, rows);
    if (preview.reason || preview.changes.length || preview.reviewItems.some(item => !item.assigned)) continue;
    const reviewed = new Set(preview.reviewItems.map(item => item.id));
    if (rows.every((row, index) => !row.assigned || preview.items[index].proposed === true || reviewed.has(row.id))) {
      return label;
    }
  }
  return "Custom";
}

// System status alone does not determine whether a role is operational. Only
// these ordinary business roles can use the global administrator's existing
// manual edit path for bulk staging. Per-grant locks and server checks remain.
const ordinarySystemRoles = new Set([
  "dms_manager", "finance_manager", "fleet_manager", "hr_manager", "hse_manager",
  "inventory_manager", "operations_manager", "procurement_manager", "rental_manager", "workshop_manager",
]);
const protectedBulkRoles = new Set([
  "system_admin", "group_admin", "company_admin", "branch_admin", "ai_manager",
  "test_role", "employee_self_service", "read_only_user",
  "algt_dms_sharepoint_pilot", "dms_icadii_saved_eid_verifier",
  "dms_four_pilot_intake", "dms_four_pilot_ai_fill", "dms_four_pilot_review",
  "dms_four_pilot_lifecycle", "icad_ii_payroll_recovery",
]);

export function bulkRoleRestriction(roleCode: string, isSystem: boolean, isGlobalAdmin = false): string | null {
  if (typeof isSystem !== "boolean" || typeof roleCode !== "string" || !roleCode.trim()) {
    return "Bulk changes require a verified business role.";
  }
  const code = roleCode.trim().toLowerCase();
  if (protectedBulkRoles.has(code) || (isSystem && !ordinarySystemRoles.has(roleCode))) {
    return "This protected role requires individual permission review.";
  }
  if ((isSystem || ordinarySystemRoles.has(code)) && isGlobalAdmin !== true) {
    return "A Global Administrator must review this business role.";
  }
  return null;
}
