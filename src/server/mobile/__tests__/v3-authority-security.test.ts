import { beforeEach, describe, expect, it, vi } from "vitest";
import { readScopeVersion } from "@/lib/reads/scope-version";
import { fleetReviewAccess } from "@/lib/global-approvals/inbox";
import { requireMobileAuthContext } from "../session-authority";
import { capabilities, employeeContext, type Db } from "../hr-reads";
import { verifyMobileDmsDelivery, verifySession } from "../dms-v5/access";

// Only the Supabase boundary is simulated. Run the production graph parser and
// access checks, including the fresh ERP session check before document delivery.
const api = vi.hoisted(() => ({
  user: vi.fn(), session: vi.fn(), graph: vi.fn(), source: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: api.user },
    rpc(name: string, args: unknown) {
      if (name === "f03_current_session_valid") return api.session();
      if (name === "mobile_dms_source") return api.source(args);
      throw new Error("Unexpected user RPC");
    },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: api.graph }) }));

const uid = "00000000-0000-4000-8000-000000000009";
const profile = {
  id: 9, auth_user_id: uid, status: "active", must_change_password: false,
  owner_company_id: 1, branch_id: 11,
};
const worker = { id: 16, owner_company_id: 1, branch_id: 11, reporting_manager_id: 10 };
const grant = (role_id: number, owner_company_id: number | null = 1, branch_id: number | null = 11) =>
  ({ role_id, owner_company_id, branch_id });

function serve(assignments: ReturnType<typeof grant>[], person = profile) {
  const grants: [string, string[]][] = [
    ["employee", ["hr.employees.view.self", "hr.leave.view.self", "hr.requests.submit.self"]],
    ["supervisor", ["hr.employees.view.team", "hr.attendance.view.team"]],
    ["hr_officer", ["hr.employees.view", "hr.medical.view"]],
    ["branch_admin", ["hr.employees.view"]],
    ["company_admin", ["hr.employees.view"]],
    ["system_admin", []],
    ["medical_only", ["hr.medical.view"]],
    ["fleet_view", ["fleet.operations.view"]],
    ["fleet_decide", ["fleet.operations.approve"]],
    ["fleet_manager", ["fleet.operations.view", "fleet.operations.approve", "fleet.operations.commercial"]],
  ];
  const codes = [...new Set(grants.flatMap(([, names]) => names))];
  api.graph.mockResolvedValue({ error: null, data: {
    profile: person, assignments,
    roles: grants.map(([role_code], i) => ({ id: i + 1, role_code })),
    permissions: codes.map((permission_code, i) => ({ id: i + 1, permission_code })),
    links: grants.flatMap(([, names], i) => names.map(name => ({
      role_id: i + 1, permission_id: codes.indexOf(name) + 1,
    }))),
  } });
}

function employeeRead(subject: typeof worker) {
  const query = {
    select: () => query, eq: () => query, is: () => query,
    maybeSingle: async () => ({ data: subject, error: null }),
  };
  return { from: () => query } as unknown as Db;
}

beforeEach(() => {
  vi.resetAllMocks();
  api.user.mockResolvedValue({ data: { user: { id: uid } }, error: null });
  api.session.mockResolvedValue({ data: true, error: null });
  serve([grant(3)]);
});

describe("mobile employee authority from current ERP assignments", () => {
  it("does not infer a link from the matching profile scope", async () => {
    serve([grant(1)]);
    const ctx = await requireMobileAuthContext();
    const read = employeeRead(worker);
    await expect(employeeContext(read, ctx, worker.id, null)).rejects.toMatchObject({ status: 403 });
    const own = await employeeContext(read, ctx, worker.id, worker.id);
    expect(capabilities(ctx, own)).toMatchObject({ leaveSubmit: true, attendance: false, renewalMedical: false });
  });

  it.each([
    ["no assigned role", [], false],
    ["direct supervisor", [grant(2)], true],
    ["supervisor at another branch", [grant(2, 1, 12)], false],
    ["branch administrator", [grant(4)], true],
    ["sibling branch administrator", [grant(4, 1, 12)], false],
    ["company administrator", [grant(5, 1, null)], true],
    ["other company administrator", [grant(5, 2, null)], false],
    ["invalid branch administrator scope", [grant(4, 1, null)], false],
    ["invalid global administrator scope", [grant(6)], false],
    ["global administrator", [grant(6, null, null)], true],
    ["second assigned company", [grant(4, 2, 21), grant(4)], true],
  ] as const)("enforces %s at record access", async (_, roles, canRead) => {
    serve([...roles]);
    const ctx = await requireMobileAuthContext();
    const result = employeeContext(employeeRead(worker), ctx, worker.id, 10);
    if (!canRead) {
      await expect(result).rejects.toMatchObject({ status: 403 });
      return;
    }
    const access = await result;
    expect(access.own).toBe(false);
    expect(capabilities(ctx, access)).toMatchObject({ leaveSubmit: false, renewalMedical: false });
  });

  it("withdraws medical visibility on role downgrade even if the navigation capability remains", async () => {
    const before = await requireMobileAuthContext();
    const details = await employeeContext(employeeRead(worker), before, worker.id, null);
    expect(capabilities(before, details).renewalMedical).toBe(true);
    serve([grant(4), grant(7), grant(3, 2, 21)]);
    const after = await requireMobileAuthContext();
    expect(after.permissionCodes).toContain("hr.medical.view");
    const current = await employeeContext(employeeRead(worker), after, worker.id, null);
    expect(capabilities(after, current).renewalMedical).toBe(false);
  });

  it("does not merge Fleet approval rights across assignments", async () => {
    serve([grant(8), grant(9, 2, 21), grant(9, 1, 12)]);
    expect(fleetReviewAccess(await requireMobileAuthContext())).toMatchObject({ dispatch: false, rental: false });
    serve([grant(8), grant(9)]);
    expect(fleetReviewAccess(await requireMobileAuthContext())).toMatchObject({ dispatch: false, rental: false });
    serve([grant(10, 2, 21)]);
    expect(fleetReviewAccess(await requireMobileAuthContext())).toMatchObject({ dispatch: true, rental: true });
  });
});

describe("mobile access changes during a read", () => {
  it("distinguishes scope changes from harmless ordering and rejects delivery of a stale search", async () => {
    serve([grant(3), grant(4, 2, 21)]);
    const before = await requireMobileAuthContext();
    serve([grant(4, 2, 21), grant(3)]);
    expect(readScopeVersion(await requireMobileAuthContext())).toBe(readScopeVersion(before));
    await verifySession(before, true);
    serve([grant(3, 1, 12), grant(4, 2, 21)]);
    const moved = await requireMobileAuthContext();
    expect(moved.permissionCodes).toEqual(before.permissionCodes);
    expect(readScopeVersion(moved)).not.toBe(readScopeVersion(before));
    await expect(verifySession(before, true)).rejects.toMatchObject({ status: 403 });
  });

  const source = {
    documentId: 126, documentVersionId: 62, documentRevision: "8", fileId: 4,
    sourceHash: "a".repeat(64), fileSha256: "b".repeat(64),
  };
  it("halts document delivery after ERP session revocation, before another source read", async () => {
    const ctx = await requireMobileAuthContext();
    api.session.mockResolvedValue({ data: false, error: null });
    await expect(verifyMobileDmsDelivery(ctx, source)).rejects.toMatchObject({ status: 403 });
    expect(api.source).not.toHaveBeenCalled();
  });

  it("revalidates the precise original, version and permission before returning a file", async () => {
    const ctx = await requireMobileAuthContext();
    api.source.mockResolvedValueOnce({ data: null, error: { code: "42501" } })
      .mockResolvedValueOnce({ data: { ...source, documentVersionId: 63 }, error: null })
      .mockResolvedValueOnce({ data: source, error: null });
    const deliver = () => verifyMobileDmsDelivery(ctx, source, ["dms.documents.download"]);
    await expect(deliver()).rejects.toMatchObject({ status: 403 });
    await expect(deliver()).rejects.toMatchObject({ status: 409 });
    await expect(deliver()).resolves.toBeUndefined();
    expect(api.source).toHaveBeenLastCalledWith({
      p_data: { documentId: 126, versionId: 62, sourceHash: source.sourceHash, fileId: 4, historical: false },
      p_caps: ["dms.documents.download"],
    });
  });
});
