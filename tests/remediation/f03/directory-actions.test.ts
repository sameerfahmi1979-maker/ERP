import { describe, expect, it } from "vitest";
import { canManageRecord, directoryActions } from "@/features/users/directory-actions";
import type { AuthContext } from "@/lib/rbac/check";

const target = { id: 42, owner_company_id: 1, branch_id: 11, can_manage_security: true };
function actor(...grants: string[]): AuthContext {
  const permissionCodes = ["users.view", ...grants];
  return {
    profile: { id: 7 }, accountStatus: "active", isAccountActive: true, permissionCodes,
    roleCodes: ["ordinary"], roleAssignments: [
      { roleId: 1, roleCode: "ordinary", ownerCompanyId: 1, branchId: 11, permissionCodes },
    ],
  } as AuthContext;
}

describe("Users directory actions", () => {
  it("keeps profile changes separate from creation, deletion, security and role assignment", () => {
    for (const grant of ["users.create", "users.delete", "users.security.manage", "users.roles.assign"]) {
      expect(directoryActions(actor(grant), target).update).toBe(false);
    }
    expect(canManageRecord(directoryActions(actor("users.create", "users.delete"), target))).toBe(false);
    expect(directoryActions(actor("users.update"), target)).toEqual({
      update: true, remove: false, security: false, assign: false, employeeLink: false,
    });
  });

  it("allows security-only management only for a directory-authorized account", () => {
    const ctx = actor("users.security.manage");
    expect(canManageRecord(directoryActions(ctx, target))).toBe(true);
    expect(directoryActions(ctx, { ...target, can_manage_security: false }).security).toBe(false);
    expect(directoryActions(ctx, { ...target, branch_id: 12 }).security).toBe(false);
    expect(directoryActions(ctx, { ...target, owner_company_id: 2 }).security).toBe(false);
    expect(directoryActions(ctx, { ...target, owner_company_id: null, branch_id: null }).security).toBe(false);
    expect(directoryActions({ ...ctx, isAccountActive: false }, target).security).toBe(false);
  });

  it("permits delegated assignment but keeps deletion and role grants off the actor's own account", () => {
    const ctx = actor("users.roles.assign", "users.delete");
    expect(canManageRecord(directoryActions(ctx, target))).toBe(true);
    expect(directoryActions(ctx, target).assign).toBe(true);
    expect(directoryActions(ctx, target).remove).toBe(true);
    expect(directoryActions(ctx, { ...target, id: 7 })).toMatchObject({ assign: false, remove: false });
  });

  it("requires a valid Global System assignment and honors a masked security result", () => {
    const ctx = actor();
    ctx.roleCodes = ["system_admin"];
    expect(directoryActions(ctx, target).update).toBe(false);
    ctx.roleAssignments = [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] }];
    expect(directoryActions(ctx, target)).toEqual({
      update: true, remove: true, security: true, assign: true, employeeLink: true,
    });
    expect(directoryActions(ctx, { ...target, can_manage_security: false }).security).toBe(false);
  });
});
