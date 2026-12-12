import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { AssessmentCards } from "@/features/workshop/assessments";
import { workshopWorkspace, type WorkshopJob } from "@/lib/workshop/workspace";
import { saveWorkshopAction } from "@/server/actions/workshop/workshop";

const mock = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), refresh: vi.fn() }));
vi.mock("next/link", () => ({ default: "a" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: mock.auth, canUseApplication: Boolean }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mock.rpc }) }));
vi.mock("@/server/operations/revalidate-command-paths", () => ({ refreshOperationsPaths: mock.refresh }));
vi.mock("@/server/actions/operations/command-refresh", () => ({ refreshOperationsCommand: vi.fn() }));

function render(job: Partial<WorkshopJob>) {
  const data = workshopWorkspace.parse({
    asset: 1, number: "F1", name: "Fixture", report: false, maintenance: false, clocks: [],
    documents: [{ document: 4, version: 4, file: 4, number: "D4", title: "Return", type: "FLEET_WORKSHOP_RETURN" }],
    cases: [{
      id: 2, kind: "inspection", reference: "F", finding: "Inspection", occurred: "2026-01-01T10:00Z", reported_by: "Tester",
      assessed_by: "Lead", outcome: "repair", diagnosis: "Repair", proof: null, blocking: true, can_refer: false,
      can_assess: false, manage: true, release: true, clock: null,
      jobs: [{
        id: 3, cycle: 1, revision: 4, state: "planned", scope: "Test", held: true, closed: null, worker: 30,
        plan_start: null, plan_end: null, actual_start: null, actual_end: null, actual_work: null, estimate: 100, cost: null,
        warranty: null, warranty_until: null, qc: null, returned: null, proof: null, independent_qc: true, workers: [], events: [],
        ...job,
      }],
    }],
  });
  return renderToStaticMarkup(<AssessmentCards data={data} />);
}

beforeEach(() => {
  mock.auth.mockReset().mockResolvedValue(true);
  mock.rpc.mockReset();
  mock.refresh.mockReset().mockReturnValue({ refreshFailed: false });
});

it("keeps routine estimates single-step and suppresses starting on an amended amount", () => {
  expect(render({})).toContain("Start work");
  const pending = render({ repair_review: "estimate", can_authorize_repair: false });
  expect(pending).not.toContain("Start work");
  expect(pending).not.toContain("Approve revised estimate");
  expect(render({ repair_review: "estimate", can_authorize_repair: true })).toContain("Approve revised estimate");
});

it("holds release for each commercial exception while retaining the independent return option", () => {
  const qc = { state: "qc", cost: 125 } as const;
  const disabled = /<button[^>]* disabled=""[^>]*>Pass QC and release Workshop hold/;
  const overrun = render({ ...qc, repair_review: "overrun", can_authorize_repair: true });
  expect(overrun).toContain("Approve actual repair cost");
  expect(overrun).toContain("Job revision 4 · Overrun AED 25.00");
  for (const cost of [null, 100]) {
    const malformed = render({ ...qc, cost, repair_review: "overrun", can_authorize_repair: true });
    expect(malformed).toContain("could not be verified");
    expect(malformed).not.toContain("Approve actual repair cost");
    expect(malformed).toMatch(disabled);
  }
  expect(overrun).toMatch(disabled);
  expect(overrun).toContain("Return for more work");
  expect(render({ ...qc, outside_variance_pending: true })).toMatch(disabled);
  expect(render(qc)).not.toMatch(disabled);
  expect(render({ ...qc, independent_qc: false })).not.toContain("Pass QC");
});

it("sends the original identity and operation to the scoped RPC and refreshes the affected job", async () => {
  const nonce = "00000000-0000-4000-8000-000000000001";
  const data = { assessment: 2, job: 3, revision: 4, reason: "Reviewed changed amount" };
  const request = { action: "authorize-repair", asset: 1, nonce, data };
  mock.auth.mockResolvedValueOnce(false);
  expect(await saveWorkshopAction(request)).toMatchObject({ ok: false, uncertain: false });
  expect(mock.rpc).not.toHaveBeenCalled();
  const receipt = { assessment: 2, job: 3, cycle: 1, state: "qc", authorized: "overrun", revision: 4, replayed: true };
  for (const mismatch of [{ revision: 3 }, { job: 4 }, { assessment: 9 }, { authorized: "estimate" }]) {
    mock.rpc.mockResolvedValueOnce({ data: { ...receipt, ...mismatch }, error: null });
    expect(await saveWorkshopAction(request)).toMatchObject({ ok: false, uncertain: true });
  }
  expect(mock.refresh).not.toHaveBeenCalled();
  mock.rpc.mockResolvedValueOnce({ data: receipt, error: null });
  expect(await saveWorkshopAction(request)).toMatchObject({ ok: true, receipt: { replayed: true } });
  expect(mock.rpc).toHaveBeenCalledWith("t21_authorize_repair", {
    p_asset: 1, p_operation: nonce, p_action: request.action, p_data: data,
  });
  expect(mock.refresh).toHaveBeenCalledWith({ kind: "workshop", asset: 1, job: 3 });
});
