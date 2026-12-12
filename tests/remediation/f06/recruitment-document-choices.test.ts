import {beforeEach, expect, it, vi} from "vitest";
import {prepareCandidateEmployeeConversion, searchCandidateDocuments} from "@/server/actions/hr/recruitment";
import {literalContains} from "@/lib/reads/search";
const m = vi.hoisted(() => ({
  auth: vi.fn(), parent: vi.fn(), from: vi.fn(), rpc: vi.fn(), limit: vi.fn(), maybeSingle: vi.fn(),
}));
vi.mock("@/lib/rbac/check", async () => ({...await import("@/lib/rbac/scope"), getAuthContext: m.auth}));
vi.mock("@/lib/supabase/server", () => ({createClient: async () => ({from: m.from, rpc: m.rpc})}));
vi.mock("@/server/reads/hr-candidate-record", () => ({readCandidateRecord: m.parent}));
vi.mock("@/server/actions/audit", () => ({logAudit: vi.fn()}));
const query = {
  select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
  or: vi.fn().mockReturnThis(), not: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
  limit: m.limit, maybeSingle: m.maybeSingle,
};
const permissions = ["hr.recruitment.manage", "hr.employees.view", "dms.documents.view"];
const subject = {id: 72, owner_company_id: 4, branch_id: 5, reporting_manager_id: null};
const preparation = {candidate: {id: 3, workspace_revision: 2, requisition_id: 1}, latest_offer: null, already_converted: true};
beforeEach(() => {
  vi.clearAllMocks();
  m.auth.mockResolvedValue({
    profile: {id: 10, must_change_password: false}, isAccountActive: true, accountStatus: "active",
    permissionCodes: permissions, roleCodes: [], globalPermissionCodes: [],
    roleAssignments: [{roleId: 1, roleCode: "hr", ownerCompanyId: 4, branchId: 5, permissionCodes: permissions}],
  });
  m.from.mockReturnValue(query);
  m.rpc.mockResolvedValue({data: preparation, error: null});
  m.parent.mockResolvedValue({success: true, data: {kind: "record", candidate: {id: 3},
    salaryAccess: {canManageCandidate: true, companyId: 4, branchId: 5}}});
});
it("searches the authorized requisition scope, escapes filters and returns bounded metadata", async () => {
  const term = 'CV_%,("';
  const rows = Array.from({length: 41}, (_, i) => ({id: i + 1, document_no: "DOC-" + i, title: "CV", notes: "PRIVATE"}));
  m.limit.mockResolvedValue({data: rows, error: null});
  const result = await searchCandidateDocuments(3, term);
  expect(m.from).toHaveBeenCalledWith("dms_documents");
  expect(query.select).toHaveBeenCalledWith("id,document_no,title");
  expect(query.eq).toHaveBeenCalledWith("is_archived", false);
  expect(query.eq).toHaveBeenCalledWith("owning_company_id", 4);
  expect(query.or).toHaveBeenCalledWith("owning_branch_id.is.null,owning_branch_id.eq.5");
  expect(query.or).toHaveBeenCalledWith(`document_no.ilike.${literalContains(term)},title.ilike.${literalContains(term)}`);
  expect(m.limit).toHaveBeenCalledWith(41);
  expect(result.data?.rows).toHaveLength(40);
  expect(result.data?.hasMore).toBe(true);
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});
it("does not look up documents after parent access is revoked", async () => {
  m.parent.mockResolvedValue({success: false, error: "Permission denied"});
  expect(await searchCandidateDocuments(3, "")).toMatchObject({success: false, denied: true});
  expect(m.from).not.toHaveBeenCalled();
});
it("distinguishes empty choices from denied or unavailable choices", async () => {
  m.limit.mockResolvedValueOnce({data: [], error: null})
    .mockResolvedValueOnce({data: [], error: {code: "42501", message: "PRIVATE"}})
    .mockRejectedValueOnce(new Error("PRIVATE"));
  expect(await searchCandidateDocuments(3, "")).toEqual({success: true, data: {rows: [], hasMore: false}});
  expect(await searchCandidateDocuments(3, "")).toMatchObject({success: false, denied: true});
  expect(await searchCandidateDocuments(3, "")).toEqual({success: false, error: "Document search is unavailable. Please retry."});
});
it.each([
  [subject, 72], [{...subject, id: 73}, null], [{...subject, branch_id: 6}, null], [{...subject, owner_company_id: 6}, null],
] as const)("returns only the actual accessible employee for %o", async (employee, expected) => {
  m.maybeSingle.mockResolvedValue({data: {candidate_id: 3, employee_id: 72, employee}, error: null});
  const result = await prepareCandidateEmployeeConversion(3);
  expect(m.from).toHaveBeenCalledWith("employee_recruitment_links");
  expect(query.eq).toHaveBeenCalledWith("candidate_id", 3);
  expect(result).toEqual({success: true, data: {...preparation, convertedEmployeeId: expected}});
});
