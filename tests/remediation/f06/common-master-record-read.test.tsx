import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { LoadError } from "@/components/erp/load-error";
import ApprovalRole from "@/app/(protected)/admin/common-master-data/approval-roles/record/[id]/page";
import Designation from "@/app/(protected)/admin/common-master-data/designations/record/[id]/page";
import DocumentRule from "@/app/(protected)/admin/common-master-data/dms-required-documents/record/[id]/page";
import WorkSite from "@/app/(protected)/admin/common-master-data/work-sites/record/[id]/page";
import NewApprovalRole from "@/app/(protected)/admin/common-master-data/approval-roles/record/new/page";
import NewDesignation from "@/app/(protected)/admin/common-master-data/designations/record/new/page";
import NewDocumentRule from "@/app/(protected)/admin/common-master-data/dms-required-documents/record/new/page";
import NewWorkSite from "@/app/(protected)/admin/common-master-data/work-sites/record/new/page";

const m = vi.hoisted(() => ({ auth: vi.fn(), read: vi.fn(), choices: vi.fn(), from: vi.fn() }));
vi.mock("@/lib/rbac/check", async () => ({ ...await import("@/lib/rbac/scope"), getAuthContext: m.auth }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ from: m.from }) }));
vi.mock("@/server/save-common-catalogue", () => ({ saveCommonCatalogue: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Error("Redirect " + url); },
  notFound: () => { throw Error("Not found"); },
}));
vi.mock("@/features/common-master-data/approval-roles/approval-role-workspace-form", () => ({ ApprovalRoleWorkspaceForm: () => null }));
vi.mock("@/features/common-master-data/designations/designation-workspace-form", () => ({ DesignationWorkspaceForm: () => null }));
vi.mock("@/features/common-master-data/dms-required-document-rules/dms-required-document-rule-form", () => ({ DmsRequiredDocumentRuleForm: () => null }));
vi.mock("@/features/common-master-data/work-sites/work-site-workspace-form", () => ({ WorkSiteWorkspaceForm: () => null }));

const globalAdmin = {
  profile: { id: 1 }, isAccountActive: true, roleCodes: ["system_admin"], permissionCodes: [], globalPermissionCodes: [],
  roleAssignments: [{ roleCode: "system_admin", roleId: 7, ownerCompanyId: null, branchId: null, permissionCodes: [] }],
} as unknown as AuthContext;

beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockResolvedValue(globalAdmin);
  m.read.mockResolvedValue({ data: { id: 12, owner_company_id: 2, branch_id: 5 }, error: null });
  m.choices.mockResolvedValue({ data: [], error: null });
  m.from.mockImplementation(() => ({
    select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
    maybeSingle: m.read, order: m.choices,
  }));
});

describe.each([
  ["approval-roles", ApprovalRole, NewApprovalRole],
  ["designations", Designation, NewDesignation],
  ["dms-required-documents", DocumentRule, NewDocumentRule],
  ["work-sites", WorkSite, NewWorkSite],
] as const)("%s record reads", (path, page, addPage) => {
  const open = (id = "12") => page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ mode: "edit" }) });
  it("admits Global Admin with no duplicate explicit grants and allows genuine empty choices", async () => {
    expect((await open()).props.mode).toBe("edit");
    expect((await addPage()).props.mode).toBe("add");
  });
  it("rejects invalid IDs before fetching and does not alias a valid row", async () => {
    await expect(open("12x")).rejects.toThrow("Not found");
    expect(m.from).not.toHaveBeenCalled();
  });
  it("keeps missing rows separate from a read failure", async () => {
    m.read.mockResolvedValueOnce({ data: null, error: null });
    await expect(open()).rejects.toThrow("Not found");
    expect(m.choices).not.toHaveBeenCalled();
  });
  it("reports revoked access separately from an outage", async () => {
    m.read.mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    await expect(open()).rejects.toThrow("Redirect /access-denied");
    expect(m.choices).not.toHaveBeenCalled();
  });
  it("preserves the edit request for failures and mismatched results without exposing details", async () => {
    m.read.mockResolvedValueOnce({ data: null, error: { code: "500", message: "PRIVATE" } })
      .mockResolvedValueOnce({ data: { id: 13 }, error: null }).mockRejectedValueOnce(Error("PRIVATE"));
    for (let i = 0; i < 3; i++) {
      const result = await open();
      expect(result.type).toBe(LoadError);
      expect(result.props.retryHref).toBe("/admin/common-master-data/" + path + "/record/12?mode=edit");
      expect(JSON.stringify(result.props)).not.toContain("PRIVATE");
    }
    expect(m.choices).not.toHaveBeenCalled();
  });
  it("does not mount a form with silently empty choices after a failed read", async () => {
    m.choices.mockResolvedValue({ data: null, error: { message: "PRIVATE" } });
    expect((await open()).type).toBe(LoadError);
    const add = await addPage();
    expect(add.type).toBe(LoadError);
    expect(add.props.retryHref).toBe("/admin/common-master-data/" + path + "/record/new");
  });
});
