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

type Verb = "view" | "create" | "edit" | "operate";
type Scope = "branch" | "company" | "global";

// One scope per preset. Company/global bundles need a confirmed global editor.
// A module that mixes scopes never promotes the broader rights by default.
const broader = new Map<string, Scope>([
  ["organizations", "company"], ["branding", "global"], ["numbering", "global"],
  ["parties", "global"], ["master_data", "global"], ["settings", "global"],
]);
const standard = new Map<string, { module: string; verb: Verb; action: string }>();
function register(module: string, verb: Verb, codes: string[], action: string = verb) {
  for (const code of codes) standard.set(code, { module, verb, action });
}
register("branding", "view", ["branding.app.view"]);
register("master_data", "view", [
  "master_data.dashboard.view", "master_data.geography.view", "master_data.lookups.view",
  "master_data.uom.view", "master_data.parties.view",
]);
register("master_data", "create", ["master_data.parties.create"]);
register("master_data", "edit", ["master_data.parties.edit"]);
register("numbering", "view", ["numbering.rules.view"]);
register("organizations", "view", ["organizations.view"]);
register("parties", "view", ["master_data.party_master.view"]);
register("settings", "view", ["settings.view"]);
register("outputs", "view", ["outputs.ops.view"]);
register("notifications", "operate", ["notifications.dismiss"], "dismiss");
register("reports", "operate", ["reports.run"], "run");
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


// Explicit edges only. A suffix or prefix is not evidence that two operations
// belong together. Every automatic target must itself be an editable routine read.
const prerequisites = new Map<string, string[]>([
  ["dms.documents.upload", ["dms.documents.view"]],
  ["dms.documents.edit", ["dms.documents.view"]],
  ["dms.validation.review", ["dms.validation.view"]],
  ["dms.entity_matching.review", ["dms.entity_matching.view"]],
  ["dms.notifications.manage", ["dms.notifications.view"]],
  ["dms.expiry.manage", ["dms.expiry.view"]],
  ["dms.renewals.manage", ["dms.renewals.view"]],
  ["dms.review_queue.manage", ["dms.review_queue.view"]],
  ["hr.employees.create", ["hr.employees.view"]],
  ["hr.employees.update", ["hr.employees.view"]],
  ["hr.employee_profile.manage", ["hr.employees.view", "hr.employee_profile.view"]],
  ["hr.attendance.manage", ["hr.attendance.view"]],
  ["hr.leave.manage", ["hr.leave.view"]],
  ["hr.compliance.manage", ["hr.compliance.view"]],
  ["branches.manage", ["branches.view"]],
  ["common_md.branches.manage", ["common_md.branches.view"]],
  ["common_md.departments.manage", ["common_md.departments.view"]],
  ["common_md.work_sites.manage", ["common_md.work_sites.view"]],
  ["notifications.dismiss", ["notifications.view"]],
  ["reports.run", ["reports.view"]],
  ["master_data.parties.create", ["master_data.parties.view"]],
  ["master_data.parties.edit", ["master_data.parties.view"]],
  ["master_data.geography.manage", ["master_data.geography.view"]],
  ["master_data.lookups.manage", ["master_data.lookups.view"]],
  ["master_data.uom.manage", ["master_data.uom.view"]],
  ["master_data.party_master.manage", ["master_data.party_master.view"]],
  ["organizations.manage", ["organizations.view"]],
  ["branding.app.manage", ["branding.app.view"]],
  ["numbering.rules.manage", ["numbering.rules.view"]],
]);

const broaderReview = new Set([
  "master_data.geography.manage", "master_data.lookups.manage", "master_data.uom.manage",
  "master_data.party_master.manage", "branding.app.manage", "organizations.manage", "numbering.rules.manage",
]);

function editableModule(row: ModuleAccessRow, globalEditor: boolean): string | null {
  const moduleCode = row.module_code.toLowerCase();
  const scope = broader.get(moduleCode) ?? "branch";
  const source = row.source_module_code === undefined ? row.module_code : row.source_module_code;
  if (row.is_active !== true || row.inherited !== false || row.lock !== null ||
      row.administrator_scope !== scope || (scope !== "branch" && globalEditor !== true)) return null;
  return typeof source === "string" && source.toLowerCase() === moduleCode ? moduleCode : null;
}

function classify(row: ModuleAccessRow, globalEditor: boolean): Verb | null {
  const rule = standard.get(row.permission_code);
  return rule && rule.module === editableModule(row, globalEditor) && rule.action === row.action_code ? rule.verb : null;
}

function reviewedLevel(row: ModuleAccessRow, globalEditor: boolean) {
  const moduleCode = editableModule(row, globalEditor);
  if (!moduleCode) return null;
  if (broader.has(moduleCode)) {
    const dependency = prerequisites.get(row.permission_code)?.[0];
    return row.action_code === "manage" && broaderReview.has(row.permission_code) && dependency &&
      standard.get(dependency)?.module === moduleCode ? "admin" : null;
  }
  return moduleReviewCandidate(row.permission_code, moduleCode, row.action_code);
}

function ambiguousModule(rows: readonly ModuleAccessRow[]) {
  return !rows.length || rows.some(row => !Number.isSafeInteger(row.id) || row.id < 1 ||
    typeof row.assigned !== "boolean" || typeof row.module_code !== "string" || !row.module_code ||
    typeof row.permission_code !== "string" || !row.permission_code) ||
    new Set(rows.map(row => row.module_code.toLowerCase())).size !== 1 ||
    new Set(rows.map(row => row.id)).size !== rows.length ||
    new Set(rows.map(row => row.permission_code.toLowerCase())).size !== rows.length;
}

/** Expand one role/module draft, never an existing saved grant. A removal
 * does not cascade. Conflicting explicit edits and unavailable prerequisites
 * must be resolved by the editor, never silently overwritten. */
export function routineDependencyChanges(
  rows: readonly ModuleAccessRow[], requested: readonly ModuleAccessChange[], globalEditor = false,
) {
  const blocked = (reason: string) => ({ reason, changes: [] as ModuleAccessChange[], dependencies: [] as string[] });
  if (ambiguousModule(rows) || new Set(requested.map(change => change.id)).size !== requested.length) {
    return blocked("Review one role and module at a time.");
  }
  const changes = new Map(requested.map(change => [change.id, change]));
  const byId = new Map(rows.map(row => [row.id, row]));
  const byCode = new Map(rows.map(row => [row.permission_code, row]));
  const dependencies = new Set<string>();
  for (const change of requested) {
    const row = byId.get(change.id);
    if (!row || row.assigned !== change.expectedAssigned || typeof change.assigned !== "boolean" ||
        row.lock !== null || row.inherited !== false || (change.assigned && row.is_active !== true)) {
      return blocked("Access changed or is protected. Review the current permissions.");
    }
    if (!change.assigned || (!classify(row, globalEditor) && !reviewedLevel(row, globalEditor))) continue;
    for (const code of prerequisites.get(row.permission_code) ?? []) {
      const required = byCode.get(code);
      if (!required || classify(required, globalEditor) !== "view" || changes.get(required.id)?.assigned === false) {
        return blocked(`Review required access for ${row.permission_name} (${code}).`);
      }
      if (required.assigned) continue;
      dependencies.add(code);
      changes.set(required.id, { id: required.id, assigned: true, expectedAssigned: false });
    }
  }
  return { reason: null, changes: [...changes.values()], dependencies: [...dependencies] };
}

const restrictedReasons = new Map<string, string>([
  ["ai", "Cross-company AI tools and provider administration require explicit review."],
  ["audit", "Audit data requires an explicit global grant."],
  ["erp", "System administration requires an explicit global grant."],
  ["finance", "Financial information and valuation require explicit grants."],
  ["roles", "Role administration requires individual review."],
  ["permissions", "Permission administration requires individual review."],
  ["users", "Identity, role assignment and account controls require individual review."],
]);

function exclusion(row: ModuleAccessRow): string {
  if (row.is_active !== true) return "Unavailable";
  if (row.inherited !== false) return "Inherited · protected";
  if (row.lock !== null) return "Locked · protected";
  if (row.administrator_scope === "held") return "Held · explicit access only";
  return "Separate decision";
}

export function moduleAccessPreview(
  level: string, rows: readonly ModuleAccessRow[], includeReviewed = false, globalEditor = false,
) {
  const counts = { added: 0, removed: 0, unchanged: 0, excluded: 0 };
  const changes: ModuleAccessChange[] = [];
  const ambiguous = ambiguousModule(rows);
  const moduleCode = ambiguous ? "" : rows[0].module_code.toLowerCase();
  const scope = ambiguous ? null : broader.get(moduleCode) ?? "branch";
  const verbs = ambiguous ? [] : rows.map(row => classify(row, globalEditor));
  const elevated = level === "manager" || level === "admin";
  const reviewItems = ambiguous || !elevated ? [] : rows.flatMap(row => {
    if (reviewedLevel(row, globalEditor) !== level) return [];
    return [{ id: row.id, code: row.permission_code, label: row.permission_name, assigned: row.assigned }];
  });
  const confirmed = new Set(includeReviewed === true ? reviewItems.map(item => item.id) : []);
  const writes = level === "user" || elevated;
  const paired = ["hr", "dms", "master_data"].includes(moduleCode);
  const dependencies = new Set<string>();
  let reason: string | null = null;
  if (ambiguous || !(moduleAccessLevels.some(option => option.id === level) ||
      modulePresetLevels.some(option => option.id === level))) {
    reason = "Select one valid module and access level.";
  } else if (level === "approve") {
    reason = "Approval rights require a separate decision.";
  } else if (restrictedReasons.has(moduleCode)) {
    reason = restrictedReasons.get(moduleCode)!;
  } else if (scope !== "branch" && globalEditor !== true) {
    reason = "A global administrator must review this module’s broader access.";
  } else if (elevated && !reviewItems.length) {
    reason = level === "manager" ? "No routine review decision is available. Approvals and held rights stay separate."
      : "No editable configuration rights are available at this scope. Check advanced permissions.";
  } else if (writes && paired && (!verbs.includes("create") || !verbs.includes("edit"))) {
    reason = "This preset requires both standard create and edit access. Review individual permissions.";
  } else if (level === "user" && !paired && !verbs.includes("operate")) {
    reason = "No routine write operation is available. Held and sensitive rights require individual review.";
  } else if (!verbs.some(Boolean)) {
    reason = "No editable standard permissions are available for this module.";
  } else if ((level === "create" || level === "edit") && !verbs.includes(level)) {
    reason = "This module has no editable standard permission for the selected action.";
  } else if (level !== "none" && !verbs.includes("view")) {
    reason = "Standard view access is unavailable. Check the module permissions.";
  }

  const proposals = rows.map((row, index) => {
    if (confirmed.has(row.id)) return true;
    const verb = verbs[index];
    if (!verb) return null;
    return level !== "none" && (writes || level === "full" || verb === "view" || level === verb);
  });
  if (!reason) {
    const codes = new Set(rows.filter((_, i) => proposals[i] === true).map(row => row.permission_code));
    for (const code of codes) {
      for (const dependency of prerequisites.get(code) ?? []) {
        if (!codes.has(dependency)) {
          reason = `Required permission ${dependency} is unavailable. Review individual permissions.`;
          break;
        }
        dependencies.add(dependency);
      }
    }
  }

  const items = rows.map((row, index) => {
    const { id, permission_code: code, permission_name: label } = row;
    const proposed = proposals[index];
    if (reason || proposed === null) {
      counts.excluded++;
      return { id, code, label, status: proposed !== null ? "No change" : exclusion(row), proposed: null };
    }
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
  return { items, counts, changes, reason, reviewItems, dependencies: reason ? [] : [...dependencies], scope };
}

/** Exact saved role comparison only. A partial set, a protected grant or any
 * additional exception must never imply an assignment or a higher level. */
export function currentModulePreset(rows: readonly ModuleAccessRow[], globalEditor = false): string {
  for (const { id, label } of modulePresetLevels) {
    const preview = moduleAccessPreview(id, rows, false, globalEditor);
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
  "dms_four_pilot_intake", "dms_four_pilot_ai_fill", "dms_four_pilot_catalog", "dms_four_pilot_review",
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
