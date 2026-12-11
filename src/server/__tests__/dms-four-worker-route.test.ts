import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/internal/dms/agent-worker/route";
import { mobileAccessToken } from "@/lib/supabase/mobile-request";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  userRpc: vi.fn(),
  adminRpc: vi.fn(),
  workerRpc: vi.fn(),
  serviceFiling: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: mocks.getUser }, rpc: mocks.userRpc }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: (name: string, params: unknown) => name === "erp_current_auth_graph"
      ? mocks.adminRpc(name, params)
      : { retry: () => mocks.workerRpc(name, params) },
  }),
}));
vi.mock("@/server/dms-four-ai-fill", () => ({ runDmsFourAiFill: vi.fn() }));
vi.mock("@/server/dms-four-lifecycle", () => ({ evaluateDmsFourLifecycle: vi.fn() }));
vi.mock("@/server/dms-four-review", () => ({ runDmsFourReview: vi.fn() }));

vi.mock("@/server/dms-four-service-filing", () => ({ runDmsFourServiceFiling: mocks.serviceFiling }));

const userId = "00000000-0000-4000-8000-000000000009";
const actorToken = "fixture.scoped.actor";
const scope = { companyId: 12, branchId: 34, serviceId: "intake-fixture" };
const intake = { ...scope, actorId: 7, token: "intake_fixture_token_0123456789abc" };
const review = { ...scope, serviceId: "review-fixture", actorId: 8, token: "review_fixture_token_0123456789abc" };
const command = { ...scope, agent: "intake", buildRevision: "fixture-revision", action: "heartbeat" };

const graph = {
  profile: {
    id: intake.actorId, auth_user_id: userId, status: "active", must_change_password: false,
    owner_company_id: 12, branch_id: 34,
  },
  assignments: [{ role_id: 1, owner_company_id: 12, branch_id: 34 }],
  roles: [{ id: 1, role_code: "dms_intake_worker" }],
  links: [{ role_id: 1, permission_id: 1 }, { role_id: 1, permission_id: 2 }],
  permissions: [
    { id: 1, permission_code: "dms.documents.upload" },
    { id: 2, permission_code: "dms.documents.preview" },
  ],
};

function post(overrides: Record<string, unknown> = {}, actor = actorToken) {
  return POST(new Request("https://fixture.invalid/api/internal/dms/agent-worker", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${intake.token}`,
      "x-dms-actor-token": actor,
    },
    body: JSON.stringify({ ...command, ...overrides }),
  }));
}

beforeEach(() => {
  vi.stubEnv("DMS_FOUR_WORKER_BINDINGS", JSON.stringify({ intake, review }));
  mocks.getUser.mockImplementation(async () => {
    expect(mobileAccessToken()).toBe(actorToken);
    return { data: { user: { id: userId } } };
  });
  mocks.userRpc.mockResolvedValue({ data: true });
  mocks.adminRpc.mockResolvedValue({ data: graph });
  mocks.workerRpc.mockResolvedValue({ data: { controlVersion: 4 } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("DMS worker route authorization", () => {
  it("uses the native actor session and dispatches the exact worker identity", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: { controlVersion: 4 } });
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("f03_current_session_valid");
    expect(mocks.workerRpc).toHaveBeenCalledExactlyOnceWith("dms_pipeline_agent_schedule", expect.objectContaining({
      p_company: scope.companyId, p_branch: scope.branchId, p_stage: "intake", p_worker: scope.serviceId,
      p_build: command.buildRevision, p_action: "heartbeat",
    }));
  });

  it("requires an actor token as well as the worker token", async () => {
    const response = await post({}, "");
    expect(response.status).toBe(401);
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it.each([1200, 50 * 1024 * 1024])("checks duplicates as the signed-in worker for %i bytes", async byteCount => {
    const data = { status: "duplicate", reason: "intake_exact_existing_intake" };
    const abortSignal = vi.fn().mockResolvedValue({ data });
    mocks.userRpc.mockImplementation(name => name === "f03_current_session_valid"
      ? Promise.resolve({ data: true })
      : { retry: () => ({ abortSignal }) });
    const effect = { originalHash: "e".repeat(64), byteCount, mime: "application/pdf" };
    const response = await post({ action: "begin_effect", checkDuplicate: true, effect, jobId: 44, fence: 2, controlVersion: 4 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data });
    expect(mocks.userRpc).toHaveBeenCalledWith("dms_four_prepare_intake_upload", {
      p_company: scope.companyId, p_branch: scope.branchId, p_worker: scope.serviceId,
      p_control_version: 4, p_job: 44, p_fence: 2, p_effect: effect,
    });
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it("rejects an oversized original before actor lookup or reserving an upload", async () => {
    const effect = { originalHash: "e".repeat(64), byteCount: 50 * 1024 * 1024 + 1, mime: "application/pdf" };
    const response = await post({ action: "begin_effect", checkDuplicate: true, effect, jobId: 44, fence: 2, controlVersion: 4 });
    expect(response.status).toBe(400);
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.userRpc).not.toHaveBeenCalled();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it("rejects a different stage token before resolving the ERP actor", async () => {
    const response = await post({ agent: "review", serviceId: review.serviceId });
    expect(response.status).toBe(401);
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it("refuses the bound service when its actor's ERP session has been revoked", async () => {
    mocks.userRpc.mockResolvedValue({ data: false });
    const response = await post();
    expect(response.status).toBe(403);
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("f03_current_session_valid");
    expect(mocks.adminRpc).not.toHaveBeenCalled();
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it.each([
    ["a sibling branch", { owner_company_id: 12, branch_id: 35 }],
    ["a different company", { owner_company_id: 56, branch_id: 78 }],
    ["a broad company grant", { owner_company_id: 12, branch_id: null }],
  ])("refuses a valid actor assigned to %s", async (_label, differentScope) => {
    mocks.adminRpc.mockResolvedValue({ data: {
      ...graph, assignments: [{ role_id: 1, ...differentScope }],
    } });
    const response = await post();
    expect(response.status).toBe(403);
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it("requires the configured actor even when another actor has the same exact grants", async () => {
    mocks.adminRpc.mockResolvedValue({ data: { ...graph, profile: { ...graph.profile, id: intake.actorId + 1 } } });
    expect((await post()).status).toBe(403);
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });
});

describe("scheduled filing authorization", () => {
  const lease = { runId: "10000000-0000-4000-8000-000000000001",
    leaseToken: "20000000-0000-4000-8000-000000000002", controlVersion: 13 };
  function scheduled(codes: string[]) {
    mocks.adminRpc.mockResolvedValue({ data: {
      ...graph, profile: { ...graph.profile, id: review.actorId },
      roles: [{ id: 1, role_code: "dms_review_worker" }],
      links: codes.map((_, index) => ({ role_id: 1, permission_id: index + 1 })),
      permissions: codes.map((permission_code, index) => ({ id: index + 1, permission_code })),
    } });
    return POST(new Request("https://fixture.invalid/api/internal/dms/agent-worker", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${review.token}`,
        "x-dms-actor-token": actorToken },
      body: JSON.stringify({ ...command, agent: "review", serviceId: review.serviceId, action: "service_file", ...lease }),
    }));
  }
  const grants = ["dms.documents.view", "dms.documents.upload", "dms.documents.preview", "dms.documents.review_ai"];
  const scoped = [...grants, "dms.documents.view.hr"];
  it("rejects a disabled service, missing HR permission or broad numbering grant", async () => {
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", "disabled");
    expect((await scheduled(scoped)).status).toBe(403);
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", "enabled");
    expect((await scheduled(grants)).status).toBe(403);
    expect((await scheduled([...scoped, "numbering.rules.generate"])).status).toBe(403);
    expect(mocks.serviceFiling).not.toHaveBeenCalled();
  });
  it("passes only the authenticated worker scope and cycle lease", async () => {
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", "enabled");
    mocks.serviceFiling.mockResolvedValue({ status: "idle" });
    const response = await scheduled(scoped);
    expect(response.status).toBe(200);
    expect(mocks.serviceFiling).toHaveBeenCalledExactlyOnceWith({ ...scope, serviceId: review.serviceId, ...lease }, expect.any(AbortSignal));
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });
});

describe("authenticated inventory observation", () => {
  const lease = "00000000-0000-4000-8000-000000000012";
  const sourceKey = "fixture-source";
  const digest = "a".repeat(64);
  const pins = { intakeSourceKey: sourceKey, intakeScopeSha256: digest };
  const claim = { action: "inventory_observe", observation: { operation: "claim", lease } };
  const registered = { ...intake, sourceKey };
  const cursor = "https://graph.microsoft.com/v1.0/drives/fixture/items/root/delta?$deltatoken=next";
  const revision = "9007199254740993";
  const common = {
    p_company: scope.companyId, p_branch: scope.branchId, p_worker: scope.serviceId,
    p_build: command.buildRevision, p_source: sourceKey, p_actor: intake.actorId, p_lease: lease,
    p_cursor: null, p_terminal: null, p_items: null, p_error: null, p_retry_seconds: null,
  };

  beforeEach(() => {
    vi.stubEnv("DMS_FOUR_WORKER_BINDINGS", JSON.stringify({ intake: registered, review }));
  });

  it("claims with native session, bound actor and registered pilot source only", async () => {
    const data = {
      state: "claimed", revision, generation: "1", cursor: null, tenant: lease, client: userId,
      drive: "fixture", root: "root", index: "index", catalog: "catalog", pilot: "pilot",
      site: "fixture.sharepoint.com," + lease + "," + userId,
    };
    mocks.workerRpc.mockResolvedValue({ data });
    const response = await post(claim);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: true, data });
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("f03_current_session_valid");
    expect(mocks.workerRpc).toHaveBeenCalledExactlyOnceWith("dms_hr_inventory_run", {
      ...common, p_action: "claim", p_revision: null,
    });
    expect(mocks.serviceFiling).not.toHaveBeenCalled();
  });

  it("refuses missing, downgraded or substituted root pins before looking up the actor", async () => {
    vi.stubEnv("DMS_FOUR_WORKER_BINDINGS", JSON.stringify({
      intake: { ...registered, intakeScopeSha256: digest }, review,
    }));
    for (const mismatch of [
      {}, { intakeSourceKey: sourceKey }, { intakeScopeSha256: digest },
      { ...pins, intakeSourceKey: "other" }, { ...pins, intakeScopeSha256: "c".repeat(64) },
      { ...pins, branchId: 35 }, { ...pins, companyId: 56 }, { ...pins, serviceId: "different" },
    ]) expect((await post({ ...claim, ...mismatch })).status).toBe(401);
    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.workerRpc).not.toHaveBeenCalled();
    mocks.workerRpc.mockResolvedValue({ data: { state: "paused" } });
    expect(await (await post({ ...claim, ...pins })).json()).toEqual({ success: true, data: { state: "paused" } });
    expect(mocks.workerRpc).toHaveBeenCalledExactlyOnceWith("dms_hr_inventory_run", {
      ...common, p_action: "claim", p_revision: null,
    });
  });

  it("cannot borrow a source, another stage, a revoked session or a sibling assignment", async () => {
    expect((await post({ ...claim, agent: "review" })).status).toBe(400);
    expect((await post({ ...claim, ...pins })).status).toBe(401);
    expect((await post(claim, "")).status).toBe(401);
    mocks.userRpc.mockResolvedValueOnce({ data: false });
    expect((await post(claim)).status).toBe(403);
    mocks.adminRpc.mockResolvedValueOnce({ data: { ...graph,
      assignments: [{ role_id: 1, owner_company_id: scope.companyId, branch_id: scope.branchId + 1 }] } });
    expect((await post(claim)).status).toBe(403);
    vi.stubEnv("DMS_FOUR_WORKER_BINDINGS", JSON.stringify({ intake, review }));
    expect((await post(claim)).status).toBe(403);
    expect(mocks.workerRpc).not.toHaveBeenCalled();
  });

  it("forwards the lease, exact revision and page once without claiming or finishing pipeline jobs", async () => {
    const items = [{ id: digest, parent: null, kind: "folder", version: null, name: digest, bytes: 0 }];
    const data = { state: "committed", revision: "9007199254740994", terminal: true };
    mocks.workerRpc.mockResolvedValue({ data });
    const response = await post({ ...claim, observation: { operation: "page", lease, revision, cursor, terminal: true, items } });
    expect(await response.json()).toEqual({ success: true, data });
    expect(mocks.workerRpc).toHaveBeenCalledExactlyOnceWith("dms_hr_inventory_run", {
      ...common, p_action: "page", p_revision: revision, p_cursor: cursor, p_terminal: true, p_items: items,
    });
  });

  it.each(["retry", "resync"])("forwards bounded %s recovery only for the supplied lease", async operation => {
    const error = operation === "resync" ? "graph_http_410" : "graph_http_429";
    mocks.workerRpc.mockResolvedValue({ data: { state: "deferred" } });
    const response = await post({ ...claim, observation: { operation, lease, revision, error, retrySeconds: 45 } });
    expect(await response.json()).toEqual({ success: true, data: { state: "deferred" } });
    expect(mocks.workerRpc).toHaveBeenCalledExactlyOnceWith("dms_hr_inventory_run", {
      ...common, p_action: operation, p_revision: revision, p_error: error, p_retry_seconds: 45,
    });
  });

  it("rejects unexpected RPC data and reports stale or denied work without replay", async () => {
    mocks.workerRpc.mockResolvedValueOnce({ data: { state: "idle", nextAt: null, unexpected: "private" } })
      .mockResolvedValueOnce({ error: { code: "42501", message: "private" } })
      .mockResolvedValueOnce({ data: { state: "stale" } });
    const invalid = await post(claim);
    expect(invalid.status).toBe(503);
    expect(await invalid.text()).not.toContain("private");
    const denied = await post(claim);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("private");
    const retry = { operation: "retry", lease, revision, error: "source_check_unavailable", retrySeconds: 60 };
    expect(await (await post({ ...claim, observation: retry })).json()).toEqual({ success: true, data: { state: "stale" } });
    expect(mocks.workerRpc).toHaveBeenCalledTimes(3);
  });
});

describe("retained originals in a leased AI Fill cycle", () => {
  const runId = "90000000-0000-4000-8000-000000000001";
  const leaseToken = "90000000-0000-4000-8000-000000000002";
  const cycle = { runId, leaseToken, controlVersion: 4, batchLimit: 25 };
  const claim = { agent: "ai_fill", action: "cycle_claim" };
  const abortSignal = vi.fn();
  beforeEach(() => {
    vi.stubEnv("DMS_FOUR_WORKER_BINDINGS", JSON.stringify({ ai_fill: intake }));
    vi.stubEnv("DMS_FOUR_RECONCILE_RETAINED", "enabled");
    mocks.adminRpc.mockResolvedValue({ data: { ...graph,
      links: [...graph.links, { role_id: 1, permission_id: 3 }],
      permissions: [...graph.permissions, { id: 3, permission_code: "dms.documents.review_ai" }] } });
    mocks.workerRpc.mockResolvedValue({ data: cycle });
    abortSignal.mockResolvedValue({ data: { examined: 2, queued: 1, held: 1 } });
    mocks.userRpc.mockImplementation(name => name === "f03_current_session_valid"
      ? Promise.resolve({ data: true }) : { retry: () => ({ abortSignal }) });
  });

  it("reuses the signed-in actor and server lease and returns only the original cycle", async () => {
    const response = await post(claim);
    expect(await response.json()).toEqual({ success: true, data: cycle });
    expect(mocks.userRpc).toHaveBeenCalledWith("dms_four_reconcile_retained", {
      p_company: 12, p_branch: 34, p_worker: scope.serviceId,
      p_control_version: 4, p_run: runId, p_run_token: leaseToken,
    });
    expect(mocks.workerRpc).toHaveBeenCalledTimes(1);
    expect(abortSignal).toHaveBeenCalledTimes(1);
  });

  it("leaves an unregistered or idle cycle unchanged", async () => {
    vi.stubEnv("DMS_FOUR_RECONCILE_RETAINED", "");
    expect((await post(claim)).status).toBe(200);
    vi.stubEnv("DMS_FOUR_RECONCILE_RETAINED", "enabled");
    mocks.workerRpc.mockResolvedValueOnce({ data: null });
    expect(await (await post(claim)).json()).toEqual({ success: true, data: null });
    expect(abortSignal).not.toHaveBeenCalled();
    expect((await post({ ...claim, intakeId: 55 })).status).toBe(400);
  });

  it("fails the leased cycle if the reconciliation response is unconfirmed", async () => {
    abortSignal.mockResolvedValue({ data: { examined: 1, queued: 1, held: 0, private: true } });
    expect((await post(claim)).status).toBe(409);
    expect(mocks.workerRpc).toHaveBeenLastCalledWith("dms_pipeline_agent_schedule", expect.objectContaining({
      p_action: "finish", p_run: runId, p_token: leaseToken, p_success: false,
    }));
  });
});
