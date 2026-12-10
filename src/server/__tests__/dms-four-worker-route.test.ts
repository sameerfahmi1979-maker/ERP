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
