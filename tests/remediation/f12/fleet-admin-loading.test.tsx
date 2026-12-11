import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import FleetTimePage from "@/app/(protected)/modules/fleet/time/page";
import FleetOperationPage from "@/app/(protected)/modules/fleet/operations/[id]/page";
import FleetDispatchPage from "@/app/(protected)/modules/fleet/operations/page";
import FleetPayrollPage from "@/app/(protected)/admin/hr/payroll/fleet-time/page";
import TripPayrollPage from "@/app/(protected)/admin/hr/payroll/trip-allowances/page";
import { readOperationsAdminSummary } from "@/server/reads/operations-admin-overview";

const mock = vi.hoisted(() => ({
  auth: vi.fn(), scopes: vi.fn(), queue: vi.fn(), rpc: vi.fn(), received: vi.fn(), order: vi.fn(),
  operations: vi.fn(), choices: vi.fn(), payroll: vi.fn(), operation: vi.fn(),
}));
vi.mock("next/link", () => ({ default: "a" }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("notFound"); } }));
vi.mock("@/lib/rbac/check", async () => ({
  ...(await vi.importActual("@/lib/rbac/scope")), getAuthContext: mock.auth,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mock.rpc }) }));
vi.mock("@/server/reads/work-queues", () => ({ readWorkQueueScopes: mock.scopes, readWorkQueue: mock.queue }));
vi.mock("@/server/actions/fleet/rental-time", () => ({
  readFleetReceivingOrders: mock.received, readFleetOrderTime: mock.order,
  readFleetPayrollQueue: mock.payroll, readFleetPayrollCandidates: mock.payroll,
}));
vi.mock("@/server/actions/fleet/trip-allowances", () => ({
  readAllowancePayrollOrders: mock.payroll, readTripAllowanceCandidates: mock.payroll,
}));
vi.mock("@/server/actions/fleet/operations", () => ({
  listFleetOperations: mock.operations, getOperationsChoices: mock.choices, getFleetOperation: mock.operation,
}));
vi.mock("@/features/fleet/operation-forms", () => ({ NewFleetOperation: () => null }));
vi.mock("@/features/fleet/time-workspace", () => ({ FleetTimeWorkspace: () => null, FleetPayrollReview: () => null }));
vi.mock("@/features/fleet/asset-form", () => ({ fleetSelectClass: "" }));

const admin = {
  profile: { id: 1 }, isAccountActive: true, roleCodes: ["system_admin"], permissionCodes: ["fleet.time.enter"],
  roleAssignments: [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: ["fleet.time.enter"] }],
};
const operator = {
  profile: { id: 2 }, isAccountActive: true, roleCodes: ["operator"], permissionCodes: ["fleet.time.enter"],
  roleAssignments: [{ roleId: 2, roleCode: "operator", ownerCompanyId: 4, branchId: 9, permissionCodes: ["fleet.time.enter"] }],
};
const render = async (page: Promise<React.ReactNode>) =>
  new Response(await renderToReadableStream(await page)).text();

beforeEach(() => {
  vi.resetAllMocks();
  mock.auth.mockResolvedValue(admin);
  mock.scopes.mockResolvedValue({ status: "ok", data: [
    { company: 4, branch: 9, company_name: "Example", branch_name: "North", kinds: ["discrepancy"] },
  ] });
  mock.queue.mockResolvedValue({ status: "ok", data: { total: 27, rows: [{ title: "Internal row" }] } });
  mock.received.mockResolvedValue([]);
});

it("loads only a selected active branch's aggregate and avoids a self-link for a global-only actor", async () => {
  const html = await render(FleetTimePage({ searchParams: Promise.resolve({ scope: "4.9", order: "37" }) }));
  expect(mock.queue).toHaveBeenCalledWith({ company: 4, branch: 9, kind: "discrepancy", page: 1, query: "" });
  expect(html).toContain("Open time checks");
  expect(html).toContain(">27<");
  expect(html).not.toContain("Internal row");
  expect(html).not.toContain("Open your assigned workflow");
  expect(mock.order).not.toHaveBeenCalled();
  expect(mock.received).not.toHaveBeenCalled();
  expect(mock.rpc).not.toHaveBeenCalled();
});

it.each([undefined, "4.0", "4.10", "5.9", ["4.9", "4.9"]])("never infers a branch from %j", async scope => {
  const html = await render(FleetTimePage({ searchParams: Promise.resolve({ scope }) }));
  expect(html).toContain("Choose scope");
  expect(mock.queue).not.toHaveBeenCalled();
});

it("does not mix administration and unrelated assignments or expose data after revocation", async () => {
  mock.auth.mockResolvedValue({ ...admin, roleAssignments: [...admin.roleAssignments,
    { ...operator.roleAssignments[0], permissionCodes: ["fleet.assets.view"] }] });
  expect(await render(FleetTimePage({ searchParams: Promise.resolve({}) }))).toContain("Choose scope");
  expect(mock.received).not.toHaveBeenCalled();
  mock.auth.mockResolvedValue({ ...admin, isAccountActive: false });
  await expect(readOperationsAdminSummary("fleet-time", 4, 9)).resolves.toEqual({ status: "restricted" });
  expect(mock.queue).not.toHaveBeenCalled();
});

it("preserves a time operator's receiving list without a link to a denied dispatch board", async () => {
  mock.auth.mockResolvedValue(operator);
  const html = await render(FleetTimePage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("No receiving assignments");
  expect(html).not.toContain("Open the Fleet operations board");
  expect(mock.scopes).not.toHaveBeenCalled();
});

it.each([FleetPayrollPage, TripPayrollPage])("keeps administrative payroll landings separate from review reads", async page => {
  const html = await render(page({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("separate payroll assignment");
  expect(html).toContain("Choose scope");
  expect(mock.payroll).not.toHaveBeenCalled();
});

it("keeps the dispatch board available when optional planning choices fail", async () => {
  mock.auth.mockResolvedValue({ ...operator, permissionCodes: ["fleet.operations.view"] });
  mock.operations.mockResolvedValue([]);
  mock.choices.mockRejectedValue(new Error("Unavailable"));
  expect(await render(FleetDispatchPage({ searchParams: Promise.resolve({}) }))).toContain("No matching Fleet operations");
});

it("uses a scoped overview for an administrator without order access and preserves ordinary denials", async () => {
  mock.operation.mockResolvedValue(null);
  const params = Promise.resolve({ id: "32" });
  expect(await render(FleetOperationPage({ params }))).toContain("Order details require a Fleet operations assignment");
  expect(mock.choices).not.toHaveBeenCalled();
  mock.auth.mockResolvedValue(operator);
  await expect(FleetOperationPage({ params })).rejects.toThrow("notFound");
});
