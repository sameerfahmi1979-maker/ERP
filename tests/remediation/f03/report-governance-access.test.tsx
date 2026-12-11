import {beforeEach, expect, it, vi} from "vitest";

const state = vi.hoisted(() => ({auth: vi.fn(), summary: vi.fn(), profiles: vi.fn(), target: vi.fn()}));
vi.mock("@/lib/rbac/check", async () => ({...await vi.importActual("@/lib/rbac/scope"), getAuthContext: state.auth}));
vi.mock("next/navigation", () => ({redirect: (path: string) => {throw Error("REDIRECT:" + path);}}));
vi.mock("@/server/actions/reports/template-governance", () => ({getGovernanceSummary: state.summary}));
vi.mock("@/server/actions/reports/templates", () => ({listBrandingProfiles: state.profiles}));
vi.mock("@/server/report-template-authority", () => ({requireReportTemplateCapability: state.target}));
vi.mock("@/features/notifications/notification-open", () => ({NotificationArrival: () => null}));
vi.mock("@/app/(protected)/admin/reports/templates/governance/governance-dashboard-client", () => ({GovernanceDashboardClient: () => null}));
import Governance from "@/app/(protected)/admin/reports/templates/governance/page";

const context = {profile: {id: 3}, isAccountActive: true, permissionCodes: ["reports.template.approve"]};
beforeEach(() => {
  vi.clearAllMocks();
  state.summary.mockResolvedValue({success: true, data: {}});
  state.profiles.mockResolvedValue({success: true, data: []});
});
it("does not load or acknowledge a template for approval-only access", async () => {
  state.auth.mockResolvedValue(context);
  await expect(Governance({searchParams: Promise.resolve({template_id: "5"})})).rejects.toThrow("REDIRECT:/access-denied");
  expect(state.target).not.toHaveBeenCalled();
  expect(state.summary).not.toHaveBeenCalled();
  expect(state.profiles).not.toHaveBeenCalled();
});
it.each(["reports.view", "reports.manage"])("loads both protected catalogues with %s", async code => {
  state.auth.mockResolvedValue({...context, permissionCodes: [code]});
  await expect(Governance({})).resolves.toBeTruthy();
  expect(state.summary).toHaveBeenCalledOnce();
  expect(state.profiles).toHaveBeenCalledOnce();
});
