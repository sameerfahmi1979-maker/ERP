import { beforeEach, expect, it, vi } from "vitest";
import { approvalActions, approvalAdapter, approvalModeChoices } from "@/lib/global-approvals/registry";
import type { ApprovalMode, ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
import { saveGlobalApprovalPolicy } from "./policies";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({
    roleAssignments: [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null }],
  }),
}));
vi.mock("@/lib/rbac/scope", () => ({ canUseApplication: () => true }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ rpc }) }));

function draft(action: string, mode: ApprovalMode): ApprovalPolicyVersion {
  const reviewer = { roleId: 4, rule: "one" as const };
  return {
    policyId: "da917b2d-b82e-414d-a7ea-a8d68cc39b62", version: 1, status: "draft",
    companyId: 1, branchId: 10, inheritGlobal: false, module: action.split(".")[0],
    action, subtype: action === "dms.document.file" ? "EMIRATES_ID" : null, mode, conditions: { revision: "a".repeat(64) },
    steps: mode === "single" ? [reviewer] : mode === "multiple" ? [reviewer, { ...reviewer, roleId: 5 }] : [],
    ...(mode === "exception_only" ? { fallback: [reviewer] } : {}),
    effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null,
  };
}

function settingsFor(p: ApprovalPolicyVersion) {
  return {
    policies: [p], policyOwners: {}, ownDraftKeys: [] as string[], history: [],
    companyOptions: [{ id: 1, name: "North" }], branchOptions: [{ id: 10, companyId: 1, name: "East" }],
    roleOptions: [4, 5].map(id => ({ id, name: "Reviewer", scope: "company", companyId: 1, moduleCode: null })),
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

it.each(approvalActions)("publishes only implemented routes within the registry ceiling for $action", async ({ action }) => {
  for (const mode of ["automatic", "exception_only", "single", "multiple"] as const) {
    const manual = mode === "single" || mode === "multiple";
    const allowed = manual
      ? ["admin.access.grant", "hr.wps.release", "hr.settlement.release", "reports.email.send"].includes(action)
      : action === "dms.document.file";
    expect(approvalModeChoices(action).includes(mode)).toBe(action === "dms.document.file" || manual);
    const definition = draft(action, mode);
    if (action === "reports.email.send") definition.branchId = null;
    rpc.mockClear();
    rpc.mockResolvedValueOnce({ data: settingsFor(definition) });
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

it("retains incomplete drafts and revocation without publishing a route for officer filing", async () => {
  const officer = draft("dms.document.file", "single");
  rpc.mockResolvedValueOnce({ data: settingsFor(officer) });
  expect(await saveGlobalApprovalPolicy(officer, "publish", "Officer review", officer)).toMatchObject({ ok: false });
  for (const intent of ["save", "revoke"] as const) {
    const definition = { ...draft("dms.document.file", "automatic"),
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
  rpc.mockResolvedValueOnce({ data: settingsFor(valid) });
  expect(await saveGlobalApprovalPolicy(valid, "publish", "Reviewed service facts", valid)).toEqual({ ok: true });
  expect(rpc.mock.calls.slice(-2).map(([name]) => name)).toEqual(["global_approval_settings", "global_approval_save"]);
});

it("refuses exception routing when the fallback reviewer is outside the filing scope", async () => {
  const p = draft("dms.document.file", "exception_only");
  rpc.mockResolvedValueOnce({ data: { ...settingsFor(p), roleOptions: [] } });
  expect(await saveGlobalApprovalPolicy(p, "publish", "Reviewed", p)).toMatchObject({ ok: false });
  expect(rpc).toHaveBeenCalledExactlyOnceWith("global_approval_settings");
});

it("requires the exact independent draft, a current branch and a reviewer in that company", async () => {
  const p = draft("hr.wps.release", "single");
  const snapshot = settingsFor(p);
  for (const data of [
    { ...snapshot, ownDraftKeys: [p.policyId + ":" + p.version] },
    { ...snapshot, policies: [] },
    { ...snapshot, policies: [{ ...p, subtype: "cheque" }] },
    { ...snapshot, branchOptions: [{ ...snapshot.branchOptions[0], companyId: 2 }] },
    { ...snapshot, roleOptions: [{ ...snapshot.roleOptions[0], companyId: 2 }] },
    { ...snapshot, roleOptions: [{ ...snapshot.roleOptions[0], moduleCode: "fleet" }] },
  ]) {
    rpc.mockResolvedValueOnce({ data });
    expect(await saveGlobalApprovalPolicy(p, "publish", "Reviewed", p)).toMatchObject({ ok: false });
  }
  rpc.mockResolvedValueOnce({ data: snapshot });
  expect(await saveGlobalApprovalPolicy(p, "publish", "Reviewed", { ...p, conditions: {} })).toMatchObject({ ok: false });
  expect(rpc.mock.calls.every(([name]) => name === "global_approval_settings")).toBe(true);
});

it("blocks impossible facts even on a direct request and never interprets no approval as a default", async () => {
  const base = draft("admin.access.grant", "single");
  for (const p of [{ ...base, conditions: { risk: "low" as const } },
    { ...base, subtype: "other" }, { ...base, fallback: base.steps }]) {
    rpc.mockResolvedValueOnce({ data: settingsFor(p) });
    expect(await saveGlobalApprovalPolicy(p, "publish", "Reviewed", p)).toMatchObject({ ok: false });
  }
  const bypass = { ...base, mode: "no_approval", steps: [] } as unknown as ApprovalPolicyVersion;
  expect(await saveGlobalApprovalPolicy(bypass, "publish", "Reviewed", bypass)).toMatchObject({ ok: false });
  expect(rpc.mock.calls.every(([name]) => name === "global_approval_settings")).toBe(true);
});

it("distinguishes an open transaction from an unconfirmed publication receipt", async () => {
  const p = draft("hr.wps.release", "single");
  rpc.mockResolvedValueOnce({ data: settingsFor(p) }).mockResolvedValueOnce({ error: { code: "PT409" } });
  expect(await saveGlobalApprovalPolicy(p, "publish", "Reviewed", p))
    .toMatchObject({ ok: false, error: expect.stringContaining("in progress") });
  rpc.mockResolvedValueOnce({ data: settingsFor(p) }).mockResolvedValueOnce({ data: { ...p, status: "published", version: 2 } });
  await expect(saveGlobalApprovalPolicy(p, "publish", "Reviewed", p)).rejects.toThrow("receipt unavailable");
});
