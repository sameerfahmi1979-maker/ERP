import { beforeEach, expect, it, vi } from "vitest";
import { approvalActions, approvalAdapter, approvalModeChoices } from "@/lib/global-approvals/registry";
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
    action, subtype: action === "dms.document.file" ? "EMIRATES_ID" : "example", mode, conditions: { revision: "a".repeat(64) },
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
    if (name === "global_approval_save") {
      const status = input.p_intent === "publish" ? "published" : input.p_intent === "save" ? "draft" : "revoked";
      return { data: { ...input.p_definition, status } };
    }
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

it.each(["automatic", "exception_only"] as const)("refuses unsupported %s filing proposals before publication", async mode => {
  const valid = draft("dms.document.file", mode);
  for (const revision of [undefined, "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64)]) {
    const definition = { ...valid, conditions: { revision } };
    expect(await saveGlobalApprovalPolicy(definition, "publish", "Check profile", definition))
      .toMatchObject({ ok: false, error: expect.stringContaining("64 lowercase hexadecimal") });
  }
  const unsupported = { ...valid, subtype: "PASSPORT" };
  expect(await saveGlobalApprovalPolicy(unsupported, "publish", "Check type", unsupported))
    .toMatchObject({ ok: false, error: expect.stringContaining("EMIRATES_ID") });
  expect(rpc.mock.calls.every(([name]) => name === "global_approval_settings")).toBe(true);
});

it("keeps manual filing, incomplete drafts and revocation available", async () => {
  for (const intent of ["publish", "save", "revoke"] as const) {
    const definition = { ...draft("dms.document.file", intent === "publish" ? "single" : "automatic"),
      subtype: "PASSPORT", conditions: {}, status: intent === "revoke" ? "published" as const : "draft" as const };
    expect(await saveGlobalApprovalPolicy(definition, intent, "Preserve existing route", definition)).toEqual({ ok: true });
  }
});

it("distinguishes direct consumers, a hold and workflows that stay native", () => {
  const consumers = approvalActions.filter(a => a.adapter !== "native" && a.adapter !== "hold");
  expect(Object.fromEntries(consumers.map(a => [a.action, a.adapter]))).toEqual({
    "admin.access.grant": "access", "dms.document.file": "filing", "reports.email.send": "report",
    "hr.wps.release": "treasury", "hr.settlement.release": "treasury",
  });
  expect(approvalAdapter("supply.purchase.commit")).toBe("hold");
  expect(approvalAdapter("hr.leave.decide")).toBe("native");
  expect(approvalAdapter("future.sensitive.release")).toBeUndefined();
});

it.each(["automatic", "exception_only"] as const)("enforces facts supplied by the revision 3 service in %s", async mode => {
  const policy = draft("dms.document.file", mode);
  for (const unsupported of [{ documentFamily: "PASSPORT" }, { minEvidenceQuality: 0 }, { risk: "low" as const },
    { currency: "AED" }, { requesterRelationship: "employee" }]) {
    const invalid = { ...policy, conditions: { ...policy.conditions, ...unsupported } };
    expect(await saveGlobalApprovalPolicy(invalid, "publish", "Invalid service facts", invalid))
      .toMatchObject({ ok: false, error: expect.stringContaining("Revision 3") });
  }
  expect(rpc.mock.calls.every(([name]) => name === "global_approval_settings")).toBe(true);
  const valid = { ...policy, conditions: { ...policy.conditions, documentFamily: "EMIRATES_ID" } };
  expect(await saveGlobalApprovalPolicy(valid, "publish", "Reviewed service facts", valid)).toEqual({ ok: true });
});
