import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuthContext } from "@/lib/rbac/check";
import { changeAgentControl } from "@/server/actions/ai-agent-center";
import { manageDmsRecurringAuthorization } from "@/server/actions/dms-recurring-authorization";
import { readDmsFourRetainedIntakes } from "@/server/dms-four-retained";
import { policy } from "./recurring-policy.fixture";

// Exercise real session validation, graph projection and scoped predicates.
// Only Supabase transport and the source reader are test doubles.
const db = vi.hoisted(() => ({
  user: vi.fn(), graph: vi.fn(), rpc: vi.fn(), from: vi.fn(), storage: vi.fn(),
  prepare: vi.fn(), verify: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: db.user }, rpc: db.rpc, from: db.from }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: db.graph, storage: { from: db.storage } }),
}));
vi.mock("@/server/dms-intake-source-attestation", () => ({ prepareIntakeSource: db.prepare }));
vi.mock("@/server/dms-verified-intake-source", () => ({ readVerifiedIntakeSource: db.verify }));

const { companyId, branchId } = policy;
const uid = "00000000-0000-4000-8000-000000000071";
const operation = "00000000-0000-4000-8000-000000000072";
const profile = {
  id: 71, auth_user_id: uid, status: "active", must_change_password: false,
  owner_company_id: companyId, branch_id: branchId,
};
function role(code: string, grants: string[], company: number | null = companyId, branch: number | null = branchId) {
  return { code, grants, company, branch };
}
function graph(...roles: ReturnType<typeof role>[]) {
  const codes = [...new Set(roles.flatMap(r => r.grants))];
  return {
    profile,
    assignments: roles.map((r, i) => ({ role_id: i + 1, owner_company_id: r.company, branch_id: r.branch })),
    roles: roles.map((r, i) => ({ id: i + 1, role_code: r.code })),
    links: roles.flatMap((r, i) => r.grants.map(code => ({ role_id: i + 1, permission_id: codes.indexOf(code) + 1 }))),
    permissions: codes.map((permission_code, i) => ({ id: i + 1, permission_code })),
  };
}

beforeEach(() => {
  vi.stubEnv("DMS_AGENT_CENTER_CONTROL_API_ENABLED", "true");
  db.user.mockResolvedValue({ data: { user: { id: uid } } });
  db.rpc.mockResolvedValueOnce({ data: true });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("T04 · DMS schedule authority", () => {
  const schedule = { mode: "recommend", intervalMinutes: 0.5, timeZone: "Asia/Dubai", maxConcurrency: 1, batchLimit: 4 };
  const configure = {
    companyId, branchId, agent: "dms.review", action: "configure", expectedRevision: 7,
    reason: "Synthetic schedule", requestId: operation, ...schedule,
  };
  const scheduler = role("scheduler", ["dms.agents.schedule"]);
  const operator = role("operator", ["dms.agents.operate"]);

  it("passes the exact branch, revision and operation to the schedule RPC and confirms its receipt", async () => {
    db.graph.mockResolvedValue({ data: graph(scheduler) });
    const state = {
      ...schedule, enabled: true, paused: false, revision: 8, workerBound: true, dailyTime: null,
      windowStart: null, windowEnd: null, nextRunAt: null, runNowAt: null, workerSeenAt: null,
      workerBuild: null, acknowledgedRevision: 7, acknowledgedAt: null, lastRunAt: null,
      lastRunStatus: null, canOperate: false, canConfigure: true,
    };
    const receipt = { requestId: operation, acceptedRevision: 8, acceptedRunId: null, replayed: false };
    db.rpc.mockResolvedValueOnce({ data: { state, receipt } });
    expect(await changeAgentControl(configure)).toEqual({ ok: true, state, receipt });
    expect(db.rpc.mock.calls).toEqual([
      ["f03_current_session_valid"],
      ["dms_pipeline_agent_control", {
        p_company: companyId, p_branch: branchId, p_action: "configure", p_stage: "review",
        p_expected_version: 7, p_request: operation, p_reason: configure.reason, p_mode: schedule.mode,
        p_interval_minutes: 0.5, p_time_zone: schedule.timeZone, p_max_concurrency: 1, p_batch_limit: 4,
        p_daily_time: null, p_window_start: null, p_window_end: null,
      }],
    ]);
  });

  it.each([
    { scope: "operate only", roles: [operator] },
    { scope: "schedule on sibling", roles: [operator, { ...scheduler, branch: branchId + 1 }] },
    { scope: "schedule in another company", roles: [operator, { ...scheduler, company: companyId + 1, branch: null }] },
  ])("denies configure before dispatch for $scope", async ({ roles }) => {
    db.graph.mockResolvedValue({ data: graph(...roles) });
    expect(await changeAgentControl(configure)).toEqual({ ok: false, reason: "denied" });
    expect(db.rpc.mock.calls).toEqual([["f03_current_session_valid"]]);
  });

  it.each([["40001", "conflict"], ["42501", "denied"]])("honors the native recheck %s without retry", async (code, reason) => {
    db.graph.mockResolvedValue({ data: graph(scheduler) });
    db.rpc.mockResolvedValueOnce({ error: { code } });
    expect(await changeAgentControl(configure)).toEqual({ ok: false, reason });
    expect(db.rpc).toHaveBeenCalledTimes(2);
  });
});

describe("T05 · revision 3 service policy issuance", () => {
  const issue = { intent: "issue", operation, policy };
  const owner = role("system_admin", [], null, null);

  it("forwards the scoped policy unchanged under explicit Global System authority", async () => {
    db.graph.mockResolvedValue({ data: graph(owner) });
    db.rpc.mockResolvedValueOnce({ data: 15 });
    expect(await manageDmsRecurringAuthorization(issue)).toEqual({ ok: true, revision: 15, operation });
    expect(db.rpc.mock.calls).toEqual([
      ["f03_current_session_valid"],
      ["dms_four_manage_service_policy", { p_operation: operation, p_policy: policy, p_revoke: null }],
    ]);
  });

  it.each([
    role("branch_admin", ["dms.admin"]), role("company_admin", ["dms.admin"], companyId, null),
    role("group_admin", ["erp.admin"], null, null), role("system_admin", ["erp.admin"]),
  ])("denies a $code assignment without explicit global system authority", async assignment => {
    db.graph.mockResolvedValue({ data: graph(assignment) });
    expect(await manageDmsRecurringAuthorization(issue)).toMatchObject({ ok: false });
    expect(db.rpc.mock.calls).toEqual([["f03_current_session_valid"]]);
  });

  it("denies a revoked session before resolving the owner", async () => {
    db.rpc.mockReset().mockResolvedValueOnce({ data: false });
    expect(await manageDmsRecurringAuthorization(issue)).toMatchObject({ ok: false });
    expect(db.graph).not.toHaveBeenCalled();
    expect(db.rpc.mock.calls).toEqual([["f03_current_session_valid"]]);
  });
});

describe("AUTH-02 · retained HR originals", () => {
  const original = { id: operation, version: "v1" };
  const sourceHash = "a".repeat(64);
  const entry = { sourceKey: "fixture", sourceVersion: "v1", intakeId: 81, resultId: null, sourceHash, original };
  const manifest = { companyId, branchId, sessions: [entry] };
  const grants = ["dms.agents.operate", "dms.documents.view", "dms.documents.upload",
    "dms.documents.preview", "dms.documents.review_ai", "dms.documents.view.hr"];

  it.each(grants)("does not borrow %s from a separate company-wide role", async code => {
    db.graph.mockResolvedValue({ data: graph(role("operator", grants.filter(g => g !== code)),
      role("supplement", [code], companyId, null)) });
    const ctx = await getAuthContext();
    expect(ctx.permissionCodes).toContain(code);
    expect(await readDmsFourRetainedIntakes(ctx, manifest)).toEqual({ status: "denied" });
    expect(db.from).not.toHaveBeenCalled();
    expect(db.storage).not.toHaveBeenCalled();
  });

  it("discards the entire inventory when the session expires during the original read", async () => {
    db.graph.mockResolvedValue({ data: graph(role("operator", grants)) });
    db.rpc.mockResolvedValueOnce({ data: true }).mockResolvedValueOnce({ data: false });
    const tables: Record<string, object> = {
      owner_companies: { id: companyId },
      branches: { id: branchId, owner_company_id: companyId },
      dms_upload_sessions: {
        id: entry.intakeId, owning_company_id: companyId, owning_branch_id: branchId,
        status: "uploaded", intake_status: "uploaded", ai_result_id: null, sha256_hash: sourceHash,
        updated_at: "2026-12-01T00:00:00Z", document_id: null, batch_id: null, temp_cleaned_at: null, is_duplicate: false,
      },
    };
    db.from.mockImplementation((table: string) => {
      const query = {
        select: () => query, eq: () => query, is: () => query,
        maybeSingle: async () => ({ data: tables[table] }),
      };
      return query;
    });
    db.prepare.mockResolvedValue({ actorId: profile.id, source: { company: companyId, branch: branchId, sha256: sourceHash, expiry: null } });
    db.verify.mockResolvedValue({ object: original, proof: { sha256: sourceHash } });
    expect(await readDmsFourRetainedIntakes(await getAuthContext(), manifest)).toEqual({ status: "denied" });
    expect(db.verify).toHaveBeenCalledTimes(1);
    expect(db.rpc.mock.calls).toEqual(Array(3).fill(["f03_current_session_valid"]));
    expect(db.graph).toHaveBeenCalledTimes(2);
  });
});
