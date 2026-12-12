import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { readDmsFourRetainedIntakes } from "../dms-four-retained";

const fakes = vi.hoisted(() => ({
  createClient: vi.fn(),
  getAuthContext: vi.fn(),
  storageFrom: vi.fn(),
  prepare: vi.fn(),
  verify: vi.fn(),
}));

vi.mock("@/lib/rbac/check", () => ({ getAuthContext: fakes.getAuthContext }));
vi.mock("@/lib/supabase/server", () => ({ createClient: fakes.createClient }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ storage: { from: fakes.storageFrom } }) }));
vi.mock("../dms-intake-source-attestation", () => ({ prepareIntakeSource: fakes.prepare }));
vi.mock("../dms-verified-intake-source", () => ({ readVerifiedIntakeSource: fakes.verify }));

const basePermissions = ["dms.agents.operate", "dms.documents.upload", "dms.documents.view", "dms.documents.preview", "dms.documents.review_ai"];
const permissions = [...basePermissions, "dms.documents.view.hr"];
const operator = { roleId: 1, roleCode: "operator", ownerCompanyId: 2, branchId: 3, permissionCodes: permissions };
const ctx: AuthContext = {
  profile: { id: 1, must_change_password: false } as AuthContext["profile"],
  email: null,
  roleCodes: ["operator"],
  permissionCodes: permissions,
  accountStatus: "active",
  isAccountActive: true,
  roleAssignments: [operator],
};
const original = { id: "e24b91da-aa29-4f4a-8f11-ad68135e2bf3", version: "proof-v2" };
const entry = { sourceKey: "graph:example:source", sourceVersion: "fixture-v1", intakeId: 42, resultId: null, sourceHash: "a".repeat(64), original };
const manifest = { companyId: 2, branchId: 3, sessions: [entry] };
const nativeIntake = {
  id: entry.intakeId, owning_company_id: 2, owning_branch_id: 3,
  status: "uploaded", intake_status: "uploaded", ai_result_id: null,
  sha256_hash: entry.sourceHash, updated_at: "2026-12-03T10:00:00+00:00",
  document_id: null, batch_id: null, temp_cleaned_at: null, is_duplicate: false,
};
const source = { id: 42, company: 2, branch: 3, sha256: entry.sourceHash, expiry: "2099-01-01T00:00:00Z",
  name: "fixture.pdf", mime: "application/pdf", size: 100, path: "synthetic/path" };

type Relation = "owner_companies" | "branches" | "dms_upload_sessions" | "dms_ai_extraction_results";
const reads = new Map<Relation, ReturnType<typeof vi.fn>>();
const readTable = vi.fn((table: Relation) => {
  const select = {
    select: () => select,
    eq: () => select,
    is: () => select,
    maybeSingle: reads.get(table),
  };
  return select;
});

beforeEach(() => {
  vi.resetAllMocks();
  for (const [table, data] of Object.entries({
    owner_companies: { id: 2 },
    branches: { id: 3, owner_company_id: 2 },
    dms_upload_sessions: nativeIntake,
    dms_ai_extraction_results: { id: 50, upload_session_id: 42, ai_status: "pending_review" },
  })) {
    reads.set(table as Relation, vi.fn().mockResolvedValue({ data, error: null }));
  }
  fakes.createClient.mockResolvedValue({ from: readTable });
  fakes.getAuthContext.mockResolvedValue(ctx);
  fakes.prepare.mockResolvedValue({ actorId: 1, source });
  fakes.verify.mockResolvedValue({ object: original, proof: { sha256: entry.sourceHash } });
  fakes.storageFrom.mockReturnValue("read-only-storage-fixture");
});

describe("retained intake inventory", () => {
  it.each([
    ["missing HR access", [{ ...operator, permissionCodes: basePermissions }]],
    ["split HR access", [
      { ...operator, permissionCodes: basePermissions },
      { ...operator, roleId: 2, roleCode: "hr", permissionCodes: ["dms.documents.view.hr"] },
    ]],
    ["split operations", [
      { ...operator, permissionCodes: permissions.slice(1) },
      { ...operator, roleId: 2, roleCode: "ops", branchId: null, permissionCodes: [permissions[0]] },
    ]],
    ["sibling branch", [{ ...operator, branchId: 4 }]],
    ["other company", [{ ...operator, ownerCompanyId: 5, branchId: null }]],
    ["global admin without business grants", [
      { ...operator, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] },
    ]],
  ] as const)("rejects %s before inspecting sources", async (_, assignments) => {
    const roleAssignments = assignments.map(a => ({ ...a, permissionCodes: [...a.permissionCodes] }));
    expect(await readDmsFourRetainedIntakes({ ...ctx, roleAssignments }, manifest)).toEqual({ status: "denied" });
    expect(fakes.createClient).not.toHaveBeenCalled();
    expect(fakes.storageFrom).not.toHaveBeenCalled();
  });

  it("identifies AI Fill work on the same verified native intake", async () => {
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toEqual({
      status: "ready", sessions: [{ ...entry, status: "ready", stage: "ai_fill" }],
    });
    expect(fakes.prepare).toHaveBeenCalledTimes(2);
    expect(fakes.storageFrom).toHaveBeenCalledExactlyOnceWith("dms-temp");
    expect(fakes.verify).toHaveBeenCalledExactlyOnceWith("read-only-storage-fixture", source);
  });

  it("rejects duplicate manifest identities before opening connections", async () => {
    expect(await readDmsFourRetainedIntakes(ctx, { ...manifest, sessions: [entry, { ...entry, sourceKey: "another" }] }))
      .toEqual({ status: "invalid" });
    expect(fakes.createClient).not.toHaveBeenCalled();
  });

  it("denies a permitted operator when the requested branch is inactive", async () => {
    reads.get("branches")!.mockResolvedValue({ data: null, error: null });
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toEqual({ status: "denied" });
    expect(fakes.verify).not.toHaveBeenCalled();
  });

  it("holds an intake whose original was replaced with an identical-byte object", async () => {
    fakes.verify.mockResolvedValue({ object: { ...original, version: "replacement" }, proof: { sha256: entry.sourceHash } });
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toMatchObject({
      status: "ready", sessions: [{ intakeId: 42, status: "held", reason: "original_unverified" }],
    });
  });

  it("holds an intake whose revision changes during access to the original", async () => {
    reads.get("dms_upload_sessions")!.mockResolvedValueOnce({ data: nativeIntake, error: null })
      .mockResolvedValueOnce({ data: { ...nativeIntake, updated_at: "2026-12-03T10:01:00Z" }, error: null });
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toMatchObject({
      status: "ready", sessions: [{ intakeId: 42, status: "held", reason: "retained_intake_changed" }],
    });
  });

  it("holds a still-pending native result until historical profile and policy evidence can be verified", async () => {
    reads.get("dms_upload_sessions")!.mockResolvedValue({
      data: { ...nativeIntake, ai_result_id: 50, intake_status: "review_pending" }, error: null,
    });
    expect(await readDmsFourRetainedIntakes(ctx, { ...manifest, sessions: [{ ...entry, resultId: 50 }] })).toMatchObject({
      status: "ready", sessions: [{ intakeId: 42, status: "held", reason: "retained_analysis_revisions_unverified" }],
    });
  });

  it("withholds the inventory when authority is revoked during the check", async () => {
    fakes.getAuthContext.mockResolvedValue({ ...ctx, roleAssignments: [] });
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toEqual({ status: "denied" });
    expect(fakes.storageFrom).not.toHaveBeenCalled();
  });

  it("discards the inventory if HR access is lost after reading the original", async () => {
    fakes.verify.mockImplementationOnce(async () => {
      fakes.getAuthContext.mockResolvedValue({ ...ctx, roleAssignments: [{ ...operator, permissionCodes: basePermissions }] });
      return { object: original, proof: { sha256: entry.sourceHash } };
    });
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toEqual({ status: "denied" });
    expect(fakes.storageFrom).toHaveBeenCalledTimes(1);
  });
});
