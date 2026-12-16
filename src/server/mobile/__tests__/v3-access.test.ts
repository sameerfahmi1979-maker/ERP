import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { access } from "../v3-access";
import { mobileCapabilities, readMobileProfile } from "../dms";

const f = vi.hoisted(() => ({
  rpc: vi.fn(), link: vi.fn(), self: vi.fn(), staff: vi.fn(), photo: vi.fn(), transport: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: f.rpc }) }));
vi.mock("@/lib/rbac/employee-access", () => ({ getLinkedEmployeeId: f.link }));
vi.mock("../hr-reads", () => ({ ownAccess: f.self, staffCapabilities: f.staff }));
vi.mock("../hr-photo", () => ({ subjectPhoto: f.photo }));
vi.mock("@/server/communications/ptt", () => ({ configuredPttTransport: f.transport }));

type Grant = NonNullable<AuthContext["roleAssignments"]>[number];
const grant = (ownerCompanyId: number, branchId: number | null, ...permissionCodes: string[]): Grant => ({
  roleId: 20, roleCode: "ordinary", ownerCompanyId, branchId, permissionCodes,
});
function actor(...grants: Grant[]): AuthContext {
  return {
    profile: { id: 5, auth_user_id: "actor", owner_company_id: 1, branch_id: 7, must_change_password: false } as AuthContext["profile"],
    accountStatus: "active", isAccountActive: true, email: null,
    roleCodes: grants.map(g => g.roleCode), permissionCodes: grants.flatMap(g => g.permissionCodes),
    roleAssignments: grants,
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  f.link.mockResolvedValue(null);
  f.self.mockResolvedValue(null);
  f.staff.mockResolvedValue({});
  f.transport.mockResolvedValue(undefined);
  f.rpc.mockImplementation(async (name: string) => {
    if (name === "erp_ptt_v1") return { data: { profileId: "5", canCreatePttChannel: false } };
    if (name === "f07_upload_scope_choices") return { data: [{ companyId: 2, branchId: 9, label: "Branch" }] };
    throw new Error("Unexpected read");
  });
});

describe("mobile access recalculation", () => {
  it("has no shortcuts when there is no grant or configured transport", async () => {
    expect((await access(actor())).shortcuts).toEqual([]);
    expect(f.rpc).not.toHaveBeenCalled();
  });
  it("denies an inactive account or forced reset before fetching any records", async () => {
    const ctx = actor(grant(1, 7, "dms.documents.upload"));
    for (const inactive of [{ ...ctx, isAccountActive: false }, { ...ctx, profile: null },
      { ...ctx, profile: { ...ctx.profile!, must_change_password: true } }]) {
      await expect(access(inactive)).rejects.toMatchObject({ status: 403 });
    }
    expect(f.link).not.toHaveBeenCalled();
    expect(f.rpc).not.toHaveBeenCalled();
  });
  it("checks an exact live upload destination, including an assigned second company", async () => {
    const ctx = actor(grant(1, 7, "hr.leave.view.self"), grant(2, 9, "dms.documents.upload"));
    expect((await access(ctx)).shortcuts).toEqual(["upload", "inbox"]);
    f.rpc.mockResolvedValueOnce({ data: [{companyId: 2, branchId: 10, label: "Sibling"}] });
    expect((await access(ctx)).shortcuts).not.toContain("upload");
    f.rpc.mockResolvedValueOnce({ data: [] });
    expect((await access(ctx)).shortcuts).not.toContain("upload");
  });
  it("never combines independent branch grants into a review shortcut or offline permit", async () => {
    const ctx = actor(grant(1, 7, "fleet.operations.view", "dms.documents.preview"),
      grant(1, 8, "fleet.operations.approve", "dms.documents.download"));
    expect((await access(ctx)).shortcuts).toEqual([]);
    expect(mobileCapabilities(actor(grant(1, 7, "dms.documents.view", "dms.documents.preview"),
      grant(1, 8, "dms.documents.download"))).offline).toBe(false);
    const same = actor(grant(1, 7, ...ctx.permissionCodes,"dms.documents.view"));
    expect(mobileCapabilities(same).offline).toBe(true);
    expect((await access(same)).shortcuts).toEqual(["inbox"]);
  });
  it("shows only a scoped roster to an unlinked supervisor", async () => {
    f.staff.mockResolvedValue({roster: true});
    const ctx = actor(grant(1, 7, "hr.attendance.view.team"));
    expect(await access(ctx)).toMatchObject({shortcuts:["attendance"],attendanceMode:"roster",photo:null});
    expect(f.photo).not.toHaveBeenCalled();
  });
  it("separates employee and site selectors and rejects unrelated document grants", () => {
    const staff=grant(1,7,"hr.employees.view");
    const site=grant(2,5,"common_md.work_sites.view","dms.documents.view");
    expect(mobileCapabilities(actor(staff,site))).toMatchObject({employeeFolders:false,siteFolders:true,records:true});
    expect(mobileCapabilities(actor({...staff,permissionCodes:[...staff.permissionCodes,"dms.documents.view"]})))
      .toMatchObject({employeeFolders:true,siteFolders:false,records:true});
  });
  it("exposes independent approval authority on profile without enabling HR or Docs", async () => {
    const ctx=actor(grant(2,9,"fleet.operations.view","fleet.operations.approve"));
    expect((await readMobileProfile(ctx)).capabilities).toMatchObject({inbox:true,hr:false,view:false,tasks:false});
  });
  it("rejects a malformed branch grant and withholds the missing upload shortcut", async () => {
    const ctx=actor({...grant(2,null,"dms.documents.upload"),roleCode:"branch_admin"});
    expect((await access(ctx)).shortcuts).not.toContain("upload");
  });
  it("does not expose team service permissions for an employee's own requests",async()=>{
    f.link.mockResolvedValue(11);
    f.self.mockResolvedValue({employeeId:11,profile:false});
    f.staff.mockImplementation(async (_db:unknown,id:number|null)=>({expanded:{work:id===null,services:id===null}}));
    const ctx=actor(grant(1,7,"hr.assignments.view.team"));
    expect(await access(ctx)).toMatchObject({photo:null,shortcuts:[],queues:{mine:false,work:false,services:false}});
    expect(f.photo).not.toHaveBeenCalled();
  });
  it("binds personal photo, attendance and work to a verified current employee link", async () => {
    const ctx = actor(grant(1, 7, "hr.employees.view.self", "hr.attendance.view.self"));
    f.link.mockResolvedValue(11);
    f.self.mockResolvedValue({employeeId:11,profile:true,attendance:true});
    f.staff.mockImplementation(async (_db: unknown, id: number|null) => ({expanded:{work:id===11}}));
    f.photo.mockResolvedValue({documentId: 40});
    const data = await access(ctx);
    expect(data).toMatchObject({employeeId:11,photo:{documentId:40},shortcuts:["attendance","inbox"],attendanceMode:"personal"});
    f.link.mockResolvedValue(12);
    const changed = await access(ctx);
    expect(changed.accessRevision).not.toBe(data.accessRevision);
    expect(changed.photo).toBeNull();
    expect(changed.shortcuts).toEqual([]);
    expect(f.photo).toHaveBeenCalledTimes(1);
  });
  it("honors current Radio profile and transport independent of channel administration", async () => {
    f.transport.mockResolvedValue("erp_relay_v1");
    expect((await access(actor())).shortcuts).toEqual(["radio"]);
    f.rpc.mockResolvedValueOnce({data:{profileId:"6",canCreatePttChannel:true}});
    expect((await access(actor())).shortcuts).toEqual([]);
  });
  it("isolates dependent service failures and never leaks internal error details", async () => {
    const ctx = actor(grant(2, 9, "dms.documents.upload","hr.attendance.view.team"));
    f.staff.mockRejectedValue(new Error("sensitive detail"));
    const data = await access(ctx);
    expect(data.shortcuts).toEqual(["upload","inbox"]);
    expect(data.accessWarnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(data)).not.toContain("sensitive detail");
  });
  it("shares an opaque profile generation and changes it on revocation, branch or principal change", async () => {
    const role = grant(1, 7, "dms.documents.view","dms.documents.download");
    const ctx = actor(role);
    const first = (await access(ctx)).accessRevision;
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(await readMobileProfile(ctx)).toMatchObject({accessRevision:first,capabilities:{inbox:true}});
    expect((await access(actor(grant(1,7,...role.permissionCodes.toReversed())))).accessRevision).toBe(first);
    expect((await access(actor())).accessRevision).not.toBe(first);
    expect((await access(actor({...role,branchId:8}))).accessRevision).not.toBe(first);
    expect((await access({...ctx,profile:{...ctx.profile!,auth_user_id:"other"}})).accessRevision).not.toBe(first);
  });
});
