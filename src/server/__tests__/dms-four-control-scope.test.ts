import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changeAgentControl, inspectAgentControl } from "@/server/actions/ai-agent-center";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  rpc: vi.fn(),
  authGraph: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: mocks.user }, rpc: mocks.rpc }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: mocks.authGraph }),
}));

const authUserId = "00000000-0000-4000-8000-000000000001";
const scope = { companyId: 12, branchId: 34, agent: "dms.intake" };
const command = {
  ...scope,
  action: "pause",
  expectedRevision: 0,
  requestId: "00000000-0000-4000-8000-000000000002",
  reason: "Synthetic scope verification",
};
const graph = {
  profile: {
    id: 73, auth_user_id: authUserId, status: "active", must_change_password: false,
    owner_company_id: 12, branch_id: 34,
  },
  assignments: [
    { role_id: 1, owner_company_id: 12, branch_id: 34 },
    { role_id: 2, owner_company_id: 56, branch_id: 78 },
  ],
  roles: [{ id: 1, role_code: "dms_operator" }, { id: 2, role_code: "dms_viewer" }],
  links: [{ role_id: 1, permission_id: 1 }, { role_id: 2, permission_id: 2 }],
  permissions: [
    { id: 1, permission_code: "dms.agents.operate" },
    { id: 2, permission_code: "dms.documents.view" },
  ],
};

beforeEach(() => {
  vi.stubEnv("DMS_AGENT_CENTER_CONTROL_API_ENABLED", "true");
  vi.stubEnv("DMS_FOUR_WORKER_COMPANY_SCOPE_ENABLED", "0");
  mocks.user.mockResolvedValue({ data: { user: { id: authUserId } } });
  mocks.authGraph.mockResolvedValue({ data: graph });
  mocks.rpc.mockResolvedValueOnce({ data: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("DMS agent control authority", () => {
  it.each([
    ["a sibling branch in the same company", { companyId: 12, branchId: 35 }],
    ["a different company with a view-only assignment", { companyId: 56, branchId: 78 }],
    ["a company and branch taken from separate assignments", { companyId: 56, branchId: 34 }],
  ])("denies operation in %s", async (_reason, differentScope) => {
    expect(await changeAgentControl({ ...command, ...differentScope })).toEqual({ ok: false, reason: "denied" });
    expect(mocks.rpc.mock.calls).toEqual([["f03_current_session_valid"]]);
  });

  it("requires an explicit scope and keeps company controls disabled by default", async () => {
    expect(await changeAgentControl({ ...command, branchId: undefined })).toEqual({ ok: false, reason: "invalid" });
    expect(await changeAgentControl({ ...command, branchId: null })).toEqual({ ok: false, reason: "unavailable" });
    expect(mocks.user).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { owner_company_id: 12, branch_id: 34 },
    { owner_company_id: 56, branch_id: null },
    { owner_company_id: null, branch_id: null },
  ])("requires an exact company capability before a company command", async assignment => {
    vi.stubEnv("DMS_FOUR_WORKER_COMPANY_SCOPE_ENABLED", "1");
    vi.stubEnv("DMS_FOUR_WORKER_COMPANY_SCOPE_ID", "12");
    mocks.authGraph.mockResolvedValue({ data: { ...graph, assignments: [{ role_id: 1, ...assignment }] } });
    expect(await changeAgentControl({ ...command, branchId: null })).toEqual({ ok: false, reason: "denied" });
    expect(mocks.rpc.mock.calls).toEqual([["f03_current_session_valid"]]);
  });

  it("dispatches an explicitly granted company command with an exact null branch", async () => {
    vi.stubEnv("DMS_FOUR_WORKER_COMPANY_SCOPE_ENABLED", "1");
    vi.stubEnv("DMS_FOUR_WORKER_COMPANY_SCOPE_ID", "12");
    mocks.authGraph.mockResolvedValue({ data: {
      ...graph, assignments: [{ role_id: 1, owner_company_id: 12, branch_id: null }],
    } });
    mocks.rpc.mockResolvedValueOnce({ error: { code: "55000" } });
    expect(await changeAgentControl({ ...command, branchId: null, action: "on" })).toEqual({ ok: false, reason: "conflict" });
    expect(mocks.rpc).toHaveBeenLastCalledWith("dms_pipeline_agent_control", expect.objectContaining({
      p_company: scope.companyId, p_branch: null, p_stage: "intake", p_action: "on",
    }));
  });

  it("stops before loading the auth graph or operating when the ERP session is revoked", async () => {
    mocks.rpc.mockReset().mockResolvedValue({ data: false });

    expect(await changeAgentControl(command)).toEqual({ ok: false, reason: "denied" });
    expect(await inspectAgentControl(scope)).toBeNull();
    expect(mocks.user).toHaveBeenCalledTimes(2);
    expect(mocks.rpc.mock.calls).toEqual([["f03_current_session_valid"], ["f03_current_session_valid"]]);
    expect(mocks.authGraph).not.toHaveBeenCalled();
  });

  it("dispatches the exact authorized branch and honors the native authority recheck", async () => {
    mocks.rpc.mockResolvedValueOnce({ error: { code: "42501" } });

    expect(await changeAgentControl(command)).toEqual({ ok: false, reason: "denied" });
    expect(mocks.rpc).toHaveBeenLastCalledWith("dms_pipeline_agent_control", expect.objectContaining({
      p_company: scope.companyId,
      p_branch: scope.branchId,
      p_stage: "intake",
      p_action: command.action,
      p_request: command.requestId,
    }));
  });
});
