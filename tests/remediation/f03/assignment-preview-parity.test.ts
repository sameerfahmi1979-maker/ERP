import { describe, expect, it } from "vitest";
import { permissions } from "../../../docs/security/administrator-capabilities.json";
import { sensitiveGrantLabel } from "@/features/users/assignment-summary";
import type { AuthContext } from "@/lib/rbac/check";
import { requiresExplicitRecordGrant, scopedGrantDecision } from "@/lib/rbac/scope";
import { previewAssignmentAccess } from "@/lib/users/assignment-preview";

type Assignment = NonNullable<AuthContext["roleAssignments"]>[number];
const catalog = permissions.map(({ code, module }) => ({
  permission_code: code, permission_name: code, module_code: module,
}));
const codes = permissions.map(row => row.code);

function grant(roleId: number, ownerCompanyId: number | null, branchId: number | null, permissionCodes = codes): Assignment {
  return { roleId, roleCode: "ordinary_" + roleId, ownerCompanyId, branchId, permissionCodes };
}

// A single-code comparison measures recorded capabilities only. Native operations
// that require multiple permissions still have to resolve them on one assignment.
function resolve(roleAssignments: Assignment[], branchId: number | null) {
  const actor: AuthContext = {
    profile: { id: 1, must_change_password: false } as AuthContext["profile"],
    email: null, accountStatus: "active", isAccountActive: true,
    roleCodes: roleAssignments.map(row => row.roleCode),
    permissionCodes: roleAssignments.flatMap(row => row.permissionCodes),
    roleAssignments,
  };
  return new Set(codes.filter(code => scopedGrantDecision(actor, [code], 1, branchId).allowed));
}

describe("Recorded permission preview and scoped resolver parity", () => {
  it.each([null, 11])("reports exact changes at company 1, branch %s across the catalog", branchId => {
    const selected = grant(1, 1, branchId);
    const others = [
      grant(1, 1, 12), grant(1, 2, 21),
      grant(2, null, null, codes.filter((_, i) => i % 5 === 0)),
      grant(3, 1, null, codes.filter((_, i) => i % 3 === 0)),
      grant(4, 1, 11, codes.filter((_, i) => i % 2 === 0)),
    ];
    const withSelected = [...others, selected];
    const before = resolve(others, branchId);
    const after = resolve(withSelected, branchId);
    const eligible = resolve([selected], branchId);
    const changed = catalog.filter(p => !before.has(p.permission_code) && after.has(p.permission_code));
    const retained = catalog.filter(p => before.has(p.permission_code) && eligible.has(p.permission_code));
    expect(changed.length).toBeGreaterThan(0);
    expect(retained.length).toBeGreaterThan(0);
    const change = { ...selected, permissions: catalog };
    expect(previewAssignmentAccess(true, others, { ...change, kind: "assign" })).toMatchObject({
      before: before.size, after: after.size, added: changed, removed: [], retained,
    });
    expect(previewAssignmentAccess(true, withSelected, { ...change, kind: "revoke" })).toMatchObject({
      before: after.size, after: before.size, added: [], removed: changed, retained,
    });
  });

  it("shows a warning category for every explicit sensitive record permission", () => {
    expect(codes.filter(code => requiresExplicitRecordGrant(code) && !sensitiveGrantLabel(code))).toEqual([]);
  });
});
