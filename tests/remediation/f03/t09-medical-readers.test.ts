import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { syntheticAuthContext } from "../../performance/fixtures/auth-context";
import { readHrSearch } from "@/server/reads/hr-search";
import { getDmsDocumentFileSignedUrl } from "@/server/actions/dms/document-files";
import { GET } from "@/app/api/dms/file/route";

// Reproduce the authorized responses from t09-medical-readers.isolated.sql.
// Keep the preflight union unchanged to exercise native denial after revocation.
const port = vi.hoisted(() => ({
  auth: vi.fn(), from: vi.fn(), rpc: vi.fn(), storage: vi.fn(), receipt: vi.fn(),
}));
vi.mock("@/lib/rbac/check", async original => ({
  ...await original<typeof import("@/lib/rbac/check")>(), getAuthContext: port.auth,
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from: port.from, rpc: port.rpc,
    auth: { getClaims: async () => ({ data: { claims: { sub: "synthetic-1", session_id: "fixture" } } }) },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ storage: { from: port.storage }, rpc: port.receipt }),
}));
vi.mock("@/server/ai/search/hr-meaning", () => ({ prepareHrSearchMeaning: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const base = ["hr.employees.view", "hr.compliance.view", "dms.documents.view", "dms.documents.view.hr",
  "dms.documents.preview", "dms.documents.download"];
const medical = "hr.medical.view";
const scope = { companyA: true, companyB: true, fileAction: true };
const file = { id: 101, document_id: 101, version_id: 1, storage_bucket: "private",
  storage_path: "fixture/101.pdf", file_name: "record.pdf", file_size_bytes: 3, mime_type: "application/pdf", sha256_hash: null };
const employees = [
  { id: 101, company: 1, branch: 11 },
  { id: 201, company: 2, branch: 21 },
];
function table(name: string) {
  let id: number | undefined, company: number | undefined, branch: number | undefined, head = false;
  const query = {
    select: (_: string, opts?: { head: boolean }) => { head = !!opts?.head; return query; },
    eq: (field: string, value: number) => {
      if (field === "id") id = value;
      if (field.endsWith("owner_company_id")) company = value;
      if (field.endsWith("branch_id")) branch = value;
      return query;
    },
    ilike: () => query, or: () => query, is: () => query, order: () => query, range: () => query,
    single: async () => ({ data: name === "dms_document_files" && id === 101 && scope.companyA ? file : null, error: null }),
    maybeSingle: async () => query.single(),
    then: (resolve: (value: unknown) => void) => {
      const visible = employees.filter(e => (e.company === 1 ? scope.companyA : scope.companyB)
        && (!company || e.company === company) && (!branch || e.branch === branch));
      const rows = visible.map(e => ({
        id: e.id, employee_code: "EMP-" + e.id, full_name_en: "Synthetic " + e.id, full_name_ar: null,
        known_name: null, mobile_number: null, personal_email: null, employee_status: "active", joining_date: null,
      }));
      const data = name === "employees" ? rows : name === "employee_medical_records"
        ? rows.filter(e => e.id === 101).map(employee => ({
          id: employee.id, employee_id: employee.id, employee, report_number: "Synthetic", examination_date: null,
          next_examination_date: null, result: null, record_type: null,
        })) : [];
      resolve({ count: data.length, data: head ? null : data, error: null });
    },
  };
  return query;
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(scope, { companyA: true, companyB: true, fileAction: true });
  port.auth.mockResolvedValue({
    ...syntheticAuthContext([...base, medical]), globalPermissionCodes: [],
    roleAssignments: [
      { roleId: 1, roleCode: "medical_reader", ownerCompanyId: 1, branchId: 11, permissionCodes: [...base, medical] },
      { roleId: 2, roleCode: "hr_officer", ownerCompanyId: 2, branchId: null, permissionCodes: base },
    ],
  });
  port.from.mockImplementation(table);
  port.rpc.mockImplementation(async (rpc, input) => ({
    data: rpc === "f03_has_document_permission" && input.document_id === 101 && scope.companyA && scope.fileAction,
    error: null,
  }));
  port.storage.mockReturnValue({ download: () => ({ asStream: async () => ({ data: new Blob(["abc"]).stream() }) }) });
  port.receipt.mockResolvedValue({ data: { eventId: 1, fileId: 101, documentId: 101 }, error: null });
});

describe("T09 employee medical search and file delivery", () => {
  it("counts only authorized scoped matches across both employers, a sibling branch and revocation", async () => {
    const search = (filters = {}) => readHrSearch({ query: "Synthetic", categories: ["employees", "compliance"], ...filters });
    expect(await search()).toMatchObject({ success: true, data: {
      totalCount: 3, groupCounts: { employees: 2, compliance: 1 }, results: [
        { employeeId: 101 }, { employeeId: 201 }, { employeeId: 101, entityType: "medical_record" },
      ],
    } });
    expect(await search({ ownerCompanyId: 2 })).toMatchObject({ data: { totalCount: 1, groupCounts: { employees: 1, compliance: 0 } } });
    expect(await search({ branchId: 12 })).toMatchObject({ data: { results: [], totalCount: 0 } });
    expect(await search({ categories: ["payroll"] })).toMatchObject({ success: false });
    scope.companyA = false;
    expect(await search()).toMatchObject({ data: { totalCount: 1, results: [{ employeeId: 201 }] } });
    scope.companyA = true;
    scope.companyB = false;
    expect(await search()).toMatchObject({ data: { totalCount: 2, groupCounts: { employees: 1, compliance: 1 } } });
  });

  it.each(["preview", "download"] as const)("checks %s at link issue and on every reuse", async action => {
    const disposition = action === "download" ? "attachment" : "inline";
    const path = "/api/dms/file?fileId=101&disposition=" + disposition;
    const request = () => new NextRequest("https://synthetic.invalid" + path);
    expect(await getDmsDocumentFileSignedUrl(101, action)).toEqual({ success: true, data: { signedUrl: path, expiresIn: 0 } });
    expect(port.rpc).toHaveBeenCalledWith("f03_has_document_permission", { document_id: 101, permission_code: "dms.documents." + action });
    expect((await getDmsDocumentFileSignedUrl(201, action)).success).toBe(false);
    expect((await getDmsDocumentFileSignedUrl(102, action)).success).toBe(false);
    expect(port.storage).not.toHaveBeenCalled();
    const delivery = await GET(request());
    expect(delivery.status).toBe(200);
    expect(await delivery.text()).toBe("abc");
    expect(delivery.headers.get("cache-control")).toContain("no-store");
    scope.fileAction = false;
    expect((await getDmsDocumentFileSignedUrl(101, action)).success).toBe(false);
    expect((await GET(request())).status).toBe(403);
    scope.companyA = false;
    expect((await GET(request())).status).toBe(404);
    expect(port.storage).toHaveBeenCalledTimes(1);
    expect(port.receipt).toHaveBeenCalledTimes(1);
  });
});
