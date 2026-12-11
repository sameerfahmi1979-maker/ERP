import { beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const port = vi.hoisted(() => ({ auth: vi.fn(), from: vi.fn(), client: vi.fn() }));
vi.mock("@/lib/rbac/check", async () => ({
  ...await vi.importActual("@/lib/rbac/scope"), getAuthContext: port.auth,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: port.client }));
vi.mock("@/components/erp/page-header", () => ({ ERPPageHeader: () => null }));
vi.mock("next/link", () => ({ default: "a" }));
import CommonMasterDataPage from "@/app/(protected)/admin/common-master-data/page";

function authorize(permissionCodes: string[], globalPermissionCodes: string[] = []) {
  port.auth.mockResolvedValue({
    profile: { id: 5 }, isAccountActive: true, roleAssignments: [], permissionCodes, globalPermissionCodes,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  port.client.mockResolvedValue({ from: port.from });
  port.from.mockImplementation((table: string) => {
    const query = {
      select: () => query, is: () => query,
      eq: () => Promise.resolve({ count: table === "work_sites" ? null : 7, error: null }),
    };
    return query;
  });
});

it("shows each permitted catalogue link and active total without a broad view grant", async () => {
  authorize(["common_md.departments.view", "common_md.work_sites.view", "common_md.approval_roles.view"]);
  const html = renderToStaticMarkup(await CommonMasterDataPage());
  expect(port.from.mock.calls.map(([table]) => table)).toEqual(["departments", "work_sites"]);
  expect(html).toContain("/admin/common-master-data/departments");
  expect(html).toContain(">7<");
  expect(html).toContain("Unavailable");
  expect(html).not.toContain("/admin/common-master-data/approval-roles");
});

it("never queries a global catalogue from an unrelated local permission", async () => {
  authorize(["common_md.designations.view"]);
  const html = renderToStaticMarkup(await CommonMasterDataPage());
  expect(port.client).not.toHaveBeenCalled();
  expect(html).not.toContain("href=");
});

it("matches the actual required-document permission despite a different table name", async () => {
  authorize(["common_md.dms_required_documents.view"], ["common_md.dms_required_documents.view"]);
  const html = renderToStaticMarkup(await CommonMasterDataPage());
  expect(port.from).toHaveBeenCalledExactlyOnceWith("dms_required_document_rules");
  expect(html).toContain("/admin/common-master-data/dms-required-documents");
});
