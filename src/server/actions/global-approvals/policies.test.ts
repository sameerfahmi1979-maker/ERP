import { beforeEach, expect, it, vi } from "vitest";
import { approvalActions, approvalModeChoices } from "@/lib/global-approvals/registry";
import type { ApprovalMode, ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
import { saveGlobalApprovalPolicy } from "./policies";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({
    roleAssignments: [{ roleCode: "system_admin", ownerCompanyId: null, branchId: null }],
  }),
}));
vi.mock("@/lib/rbac/scope", () => ({ canUseApplication: () => true }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ rpc }) }));

function draft(action: string, mode: ApprovalMode): ApprovalPolicyVersion {
  const reviewer = { roleId: 4, rule: "one" as const };
  return {
    policyId: "da917b2d-b82e-414d-a7ea-a8d68cc39b62", version: 1, status: "draft",
    companyId: 1, branchId: 10, inheritGlobal: false, module: action.split(".")[0],
    action, subtype: "example", mode, conditions: { revision: "a".repeat(64) },
    steps: mode === "single" ? [reviewer] : mode === "multiple" ? [reviewer, { ...reviewer, roleId: 5 }] : [],
    ...(mode === "exception_only" ? { fallback: [reviewer] } : {}),
    effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null,
  };
}

beforeEach(() => {
  rpc.mockReset().mockImplementation((name, input) => {
    if (name === "global_approval_settings") return { data: {
      policies: [], policyOwners: {}, ownDraftKeys: [], roleOptions: [], companyOptions: [], branchOptions: [], history: [],
    } };
    if (name === "global_approval_save") return { data: { ...input.p_definition, status: "published" } };
    throw new Error("Unexpected RPC");
  });
});

it("exposes review choices only before action selection and for unknown actions", async () => {
  expect(approvalActions).toHaveLength(30);
  expect(new Set(approvalActions.map(a => a.action)).size).toBe(30);
  expect(approvalModeChoices(null)).toEqual(["single", "multiple"]);
  expect(approvalModeChoices("dms.unknown")).toEqual(["single", "multiple"]);
  const p = draft("dms.unknown", "single");
  expect(await saveGlobalApprovalPolicy(p, "publish", "Unknown operation", p)).toMatchObject({ ok: false });
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(["global_approval_settings"]);
});

it.each(approvalActions)("matches the editor and server registry limits for $action", async ({ action }) => {
  for (const mode of ["automatic", "exception_only", "single", "multiple"] as const) {
    const allowed = action === "dms.document.file" || mode === "single" || mode === "multiple";
    expect(approvalModeChoices(action).includes(mode)).toBe(allowed);
    const definition = draft(action, mode);
    rpc.mockClear();
    const result = await saveGlobalApprovalPolicy(definition, "publish", "Review route", definition);
    expect(result.ok).toBe(allowed);
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(allowed
      ? ["global_approval_settings", "global_approval_save"] : ["global_approval_settings"]);
  }
});
