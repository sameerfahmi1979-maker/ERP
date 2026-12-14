import { expect, it } from "vitest";
import { matrixAssigned, permissionEditReason, roleModuleRows } from "@/features/permissions/permission-access";
import type { Permission, Role } from "@/types/domain";

const permission = {
  id: 101, permission_code: "dms.catalog.autonomous_manage", permission_name: "DMS — Autonomous Catalog Management",
  module_code: "dms", action_code: "autonomous_manage", administrator_scope: "global", is_active: true,
} as Permission;
const editor = { canManage: true, isGlobalAdmin: true, heldRoleIds: [] };
const worker = (stage: string) => ({
  id: 7, role_code: "dms_four_pilot_" + stage, is_system_role: false, is_active: true,
}) as Role;

it.each(["ai_fill", "review"])("allows Global System administrators to grant and revoke %s", stage => {
  const role = worker(stage);
  for (const assigned of [false, true]) {
    const [row] = roleModuleRows([permission], role, "dms", new Map([["101:7", assigned]]), new Map(), editor);
    expect(row).toMatchObject({ assigned, lock: null, inherited: false, permission_name: permission.permission_name });
    expect(permissionEditReason(role, permission, assigned, { ...editor, isGlobalAdmin: false })).toBeTruthy();
  }
  expect(permissionEditReason({ ...role, is_active: false }, permission, true, editor)).toBeNull();
});

it("does not display implicit machine access or offer unrelated grants", () => {
  for (const role_code of ["system_admin", "company_admin", "branch_admin", "group_admin"]) {
    const role = { ...worker("review"), role_code, is_system_role: true };
    expect(matrixAssigned(role, permission, false)).toBe(false);
    expect(permissionEditReason(role, permission, false, editor)).toBeTruthy();
  }
  for (const stage of ["intake", "lifecycle", "review_copy"]) {
    expect(permissionEditReason(worker(stage), permission, false, editor)).toBeTruthy();
  }
  expect(permissionEditReason(worker("intake"), { ...permission, permission_code: "dms.documents.view" },
    false, editor)).toBeNull();
});
