import type React from "react";
import {beforeEach, expect, it, vi} from "vitest";
import type {AuthContext} from "@/lib/rbac/check";
const state = vi.hoisted(() => ({auth: vi.fn(), database: vi.fn(), registry: {} as Record<string, unknown>, query: [] as unknown[][]}));
vi.mock("@/lib/rbac/check", async () => ({...await vi.importActual("@/lib/rbac/scope"), getAuthContext: state.auth}));
// The SSR route's pre-existing registry client is deliberately unchanged. This
// is not the new scoped criterion reader and not acceptance of registry adoption.
vi.mock("@/lib/supabase/admin", () => ({createAdminClient: state.database}));
vi.mock("@/features/report-center/report-run-page", () => ({ReportRunPage: () => null}));
vi.mock("next/navigation", () => ({redirect: (path: string) => {throw Error(`REDIRECT:${path}`);}, notFound: () => {throw Error("NOT_FOUND");}}));
import Page from "@/app/(protected)/admin/reports/run/[reportCode]/page";
import {availableHrReports} from "@/server/report-screen-access";
const auth = {profile: {id: 1, auth_user_id: "synthetic"}, isAccountActive: true, accountStatus: "active", roleCodes: [], permissionCodes: ["reports.view", "reports.run"], globalPermissionCodes: ["reports.view"], roleAssignments: []} as unknown as AuthContext;
beforeEach(() => {
  state.auth.mockReset().mockResolvedValue(auth); state.query = []; state.registry = {report_code: "SYNTHETIC", required_permissions: ["reports.run"]};
  const query: Record<string, unknown> = {maybeSingle: async () => ({data: state.registry, error: null})};
  for (const method of ["select", "eq", "is"]) query[method] = (...args: unknown[]) => {state.query.push([method, ...args]); return query;};
  state.database.mockReset().mockReturnValue({from: () => query});
});
it("the SSR call passes the existing live context unchanged and keeps existing route/initial-filter semantics", async () => {
  const result = await Page({params: Promise.resolve({reportCode: "synthetic"}), searchParams: Promise.resolve({employee_id: "701", search: "", unrelated: "kept-as-before"})});
  const child = result.props.children as React.ReactElement<Record<string, unknown>>;
  expect(state.auth).toHaveBeenCalledTimes(1); expect(child.props.authContext).toBe(auth); expect(child.props.initialFilters).toEqual({employee_id: "701", unrelated: "kept-as-before"});
  expect(state.query).toContainEqual(["eq", "report_code", "SYNTHETIC"]);
});
it.each([null, "reports.view", "reports.run"])("rejects incomplete report access before the registry lookup (%s)", async grant => {
  state.auth.mockResolvedValue({...auth, permissionCodes: grant ? [grant] : []}); await expect(Page({params: Promise.resolve({reportCode: "synthetic"}), searchParams: Promise.resolve({})})).rejects.toThrow("REDIRECT:/admin/reports");
  expect(state.database).not.toHaveBeenCalled();
});
it("checks global matrix access and admits an active null-scope system administrator without explicit grants", async () => {
  state.registry = {report_code: "ADMIN_PERMISSION_MATRIX", required_permissions: ["reports.run", "reports.view"]};
  const open = () => Page({params: Promise.resolve({reportCode: "ADMIN_PERMISSION_MATRIX"}), searchParams: Promise.resolve({})});
  state.auth.mockResolvedValue({...auth, permissionCodes: [...auth.permissionCodes, "roles.view"]});
  await expect(open()).rejects.toThrow("REDIRECT:/admin/reports");
  const assignment = {roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: []};
  state.auth.mockResolvedValue({...auth, permissionCodes: [], globalPermissionCodes: [], roleAssignments: [assignment]});
  await expect(open()).resolves.toBeTruthy();
  state.auth.mockResolvedValue({...auth, permissionCodes: [], roleAssignments: [{...assignment, ownerCompanyId: 3}]});
  await expect(open()).rejects.toThrow("REDIRECT:/admin/reports");
});
it("does not open a screen whose ordinary registry read would be scoped out", async () => {
  state.auth.mockResolvedValue({...auth, globalPermissionCodes: []});
  await expect(Page({params: Promise.resolve({reportCode: "synthetic"}), searchParams: Promise.resolve({})})).rejects.toThrow("REDIRECT:/admin/reports");
});
it("an unrelated registry grant cannot satisfy a missing report requirement", async () => {
  state.registry.required_permissions = ["reports.run", "unheld.synthetic.permission"];
  await expect(Page({params: Promise.resolve({reportCode: "synthetic"}), searchParams: Promise.resolve({})})).rejects.toThrow("REDIRECT:/admin/reports");
});
it("filters HR shortcuts independently and does not imply banking access from payroll", () => {
  const links = [
    {reportCode: "HR_ATTENDANCE_SUMMARY" as const, label: "Attendance"},
    {reportCode: "HR_LEAVE_BALANCE" as const, label: "Leave"},
    {reportCode: "HR_WPS_READINESS" as const, label: "WPS"},
  ];
  const actor = {...auth, permissionCodes: [...auth.permissionCodes, "hr.attendance.view", "hr.payroll.view"]};
  expect(availableHrReports(actor, links)).toEqual([links[0]]);
  expect(availableHrReports({...actor, globalPermissionCodes: []}, links)).toEqual([]);
  expect(availableHrReports({...actor, permissionCodes: [...actor.permissionCodes, "hr.banking.view"]}, links)).toEqual([links[0], links[2]]);
});
