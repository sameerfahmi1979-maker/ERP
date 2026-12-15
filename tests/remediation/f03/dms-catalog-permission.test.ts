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

it.each(["ai_fill", "catalog"])("allows Global System administrators to grant and revoke %s", stage => {
  const role = worker(stage);
  for (const assigned of [false, true]) {
    const [row] = roleModuleRows([permission], role, "dms", new Map([["101:7", assigned]]), new Map(), editor);
    expect(row).toMatchObject({ assigned, lock: null, inherited: false, permission_name: permission.permission_name });
    expect(permissionEditReason(role, permission, assigned, { ...editor, isGlobalAdmin: false })).toBeTruthy();
  }
  expect(permissionEditReason({ ...role, is_active: false }, permission, true, editor)).toBeNull();
});

it("allows retiring the Review grant without allowing a new one", () => {
  expect(permissionEditReason(worker("review"), permission, false, editor)).toBeTruthy();
  expect(permissionEditReason(worker("review"), permission, true, editor)).toBeNull();
  expect(permissionEditReason(worker("review"), permission, true, { ...editor, isGlobalAdmin: false })).toBeTruthy();
});

it("limits new Catalog grants and preserves revocation on disabled roles and permissions", () => {
  const role = worker("catalog");
  for (const permission_code of ["dms.documents.view", "dms.documents.preview", "dms.documents.view.hr",
    permission.permission_code]) {
    const grant = { ...permission, permission_code };
    expect(permissionEditReason(role, grant, false, editor)).toBeNull();
    expect(permissionEditReason(role, grant, false, { ...editor, isGlobalAdmin: false })).toBeTruthy();
    expect(permissionEditReason(role, grant, false, { ...editor, heldRoleIds: [role.id] })).toBeTruthy();
    expect(permissionEditReason({ ...role, is_system_role: true }, grant, false, editor)).toBeTruthy();
    expect(permissionEditReason({ ...role, is_active: false }, grant, false, editor)).toBeTruthy();
    expect(permissionEditReason(role, { ...grant, is_active: false }, false, editor)).toBeTruthy();
    expect(permissionEditReason({ ...role, is_active: false }, { ...grant, is_active: false }, true, editor)).toBeNull();
  }
  for (const permission_code of ["dms.documents.upload", "dms.documents.review_ai", "dms.admin",
    "dms.documents.view.finance", "numbering.rules.generate", "roles.manage"]) {
    expect(permissionEditReason(role, { ...permission, permission_code }, false, editor)).toBeTruthy();
    expect(permissionEditReason(role, { ...permission, permission_code }, true, editor)).toBeNull();
  }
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
