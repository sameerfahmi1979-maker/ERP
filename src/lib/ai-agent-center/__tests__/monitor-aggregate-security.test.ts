import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_RUNTIME_STAGES } from "@/lib/ai-agent-center/monitor";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import { readAgentCenterSnapshot } from "@/server/reads/ai-agent-center";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc }) }));

const confirmedAt = "2026-12-04T08:00:00Z";
const scope = { companyId: 1, branchId: null };
const view = "dms.documents.view";
// Run against both versions of the reader during the rolling upgrade.
const withCatalog = AGENT_RUNTIME_STAGES.some((stage: string) => stage === "catalog");
const context: AuthContext = {
  profile: { must_change_password: false } as AuthContext["profile"],
  email: null,
  roleCodes: ["dms_viewer"],
  permissionCodes: [view],
  accountStatus: "active",
  isAccountActive: true,
  roleAssignments: [{ roleId: 1, roleCode: "dms_viewer", ownerCompanyId: 1, branchId: 11, permissionCodes: [view] }],
};

function workflowSnapshot(companyId = 1, branchId: number | null = null) {
  return {
    scope: {
      companyId, branchId, company: "Fixture Company",
      branch: branchId === null ? "All authorized branches" : "Fixture Branch",
    },
    choices: [{ id: companyId, label: "Fixture Company", branches: [{ id: 11, label: "Fixture Branch" }] }],
    totals: { filed: 0, duplicate: 0, review: 0, failed: 0 },
    cases: [],
    selectedCase: null,
    attention: null,
    checkpoint: null,
    laneActivity: { intakeRunning: false, extractionRunning: false, reviewWaiting: false },
    intakeProgress: null,
    confirmedAt,
    hasMore: false,
  };
}

function telemetry(includeCatalog = withCatalog) {
  const runtimes = AGENT_RUNTIME_STAGES.filter((stage: string) => includeCatalog || stage !== "catalog").map(stage => ({
    stage,
    enabled: null,
    paused: null,
    mode: null,
    controlVersion: null,
    acknowledgedVersion: null,
    acknowledgedAt: null,
    runNowAt: null,
    lastRunAt: null,
    lastRunStatus: null,
    heartbeatAt: null,
    heartbeatStatus: "unbound",
    queue: { waiting: 0, running: 0, held: 0, retryScheduled: 0 },
    schedule: null,
  }));
  return {
    confirmedAt,
    canControl: false,
    runtimes,
    counts: { discovered: 0, uploaded: 0, aiFilled: 0, filed: 0, duplicates: 0, renewals: 0, held: 0, failed: 0 },
    events: [],
    attention: [],
    selectedCase: null,
    selectedEvents: [],
    hasMore: false,
    scopeCoverage: { scoped: 1, observed: 0 },
    scopeRuntimes: [{ branchId: 11, branchLabel: "Fixture Branch", runtimes }],
  };
}

function readResult(data: unknown) {
  rpc.mockResolvedValueOnce({ data, error: null });
}

beforeEach(() => {
  rpc.mockReset();
  vi.mocked(getAuthContext).mockReset().mockResolvedValue(context);
});

describe("Agent Center aggregate monitor authorization", () => {
  it("queries aggregate telemetry with a null branch and preserves the exact confirmed scope", async () => {
    readResult(workflowSnapshot());
    readResult(telemetry());

    const result = await readAgentCenterSnapshot(scope);

    expect(rpc).toHaveBeenNthCalledWith(2, "dms_agent_center_monitor", {
      p_company: 1, p_branch: null, p_search: "", p_outcome: null, p_case: null, p_offset: 0, p_company_only: false, p_activity: true, p_business: true,
      ...(withCatalog ? { p_catalog: true } : {}),
    });
    expect(result).toMatchObject({
      success: true,
      data: { scope, monitor: { canControl: false, scopeCoverage: { scoped: 1, observed: 0 } } },
    });
  });

  it("denies an unassigned aggregate company before the legacy monitor fallback", async () => {
    readResult(workflowSnapshot(2));
    rpc.mockResolvedValue({ data: null, error: { code: "PGRST202" } });
    await expect(readAgentCenterSnapshot({})).resolves.toEqual({ success: false, error: "Permission denied" });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("admits Global System scope for another company without requiring a profile company", async () => {
    vi.mocked(getAuthContext).mockResolvedValue({
      ...context, roleCodes: ["system_admin"], permissionCodes: [],
      roleAssignments: [{ roleId: 2, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] }],
    });
    readResult(workflowSnapshot(2));
    readResult(telemetry());
    await expect(readAgentCenterSnapshot({})).resolves.toMatchObject({
      success: true, data: { scope: { companyId: 2 }, canViewCompanyScope: true },
    });
  });

  it("denies an inactive account before making an RPC", async () => {
    vi.mocked(getAuthContext).mockResolvedValue({ ...context, accountStatus: "inactive", isAccountActive: false });

    await expect(readAgentCenterSnapshot(scope)).resolves.toEqual({ success: false, error: "Permission denied" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    { companyId: 2, branchId: null },
    { companyId: 1, branchId: 22 },
  ])("rejects a workflow snapshot outside the requested scope (%o)", async confirmedScope => {
    readResult(workflowSnapshot(confirmedScope.companyId, confirmedScope.branchId));

    await expect(readAgentCenterSnapshot(scope)).resolves.toEqual({ success: false, error: "Permission denied" });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("denies a sibling branch to a branch-scoped viewer", async () => {
    readResult(workflowSnapshot(1, 22));

    await expect(readAgentCenterSnapshot({ companyId: 1, branchId: 22 })).resolves.toEqual({
      success: false, error: "Permission denied",
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("honors database denial after the workflow snapshot succeeds", async () => {
    readResult(workflowSnapshot());
    rpc.mockResolvedValueOnce({ data: null, error: { code: "42501" } });

    await expect(readAgentCenterSnapshot(scope)).resolves.toEqual({ success: false, error: "Permission denied" });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("falls back to the verified workflow only when the monitor RPC has not been deployed", async () => {
    const snapshot = workflowSnapshot();
    readResult(snapshot);
    if (withCatalog) rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
    rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
    rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });

    rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
    await expect(readAgentCenterSnapshot(scope)).resolves.toEqual({ success: true, data: snapshot });
    expect(rpc).toHaveBeenCalledTimes(withCatalog ? 5 : 4);
  });

  it("falls back to the older scoped monitor without inventing worker completions", async () => {
    readResult(workflowSnapshot());
    if (withCatalog) rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
    rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
    readResult(telemetry(false));
    const result = await readAgentCenterSnapshot(scope);
    const args = rpc.mock.calls[withCatalog ? 3 : 2][1];
    expect(args).not.toHaveProperty("p_business");
    expect(args).toHaveProperty("p_activity", true);
    expect(result.success && result.data.monitor?.runtimes.map(row => row.stage))
      .toEqual(["intake", "ai_fill", "review", "lifecycle"]);
    expect(result.success && result.data.monitor?.business).toBeUndefined();
    expect(result.success && result.data.monitor?.runtimes[0].lastWorkAt).toBeUndefined();
  });

  const business = {
    reviewed: 76, approved: 1, recovered: 1, exceptions: 3, pendingRecovery: 95,
    categoriesCreated: 1, typesCreated: 2, metadataCreated: 25, tagsCreated: 4, tagsAssigned: 5,
  };
  const measured = {
    ...telemetry(), business,
    counts: { ...telemetry().counts, discovered: 100, uploaded: 99, aiFilled: 76, held: 98, duplicates: 1, filed: 1 },
  };

  it.runIf(withCatalog)("preserves legacy business totals only when the new overload is missing", async () => {
    readResult(workflowSnapshot());
    rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
    readResult({ ...telemetry(false), business, counts: measured.counts });
    const result = await readAgentCenterSnapshot(scope);
    expect(rpc.mock.calls[2][1]).not.toHaveProperty("p_catalog");
    expect(rpc.mock.calls[2][1]).toHaveProperty("p_business", true);
    expect(result.success && result.data.monitor?.business).toEqual(business);
    expect(result.success && result.data.monitor?.runtimes.map(row => row.stage))
      .toEqual(["intake", "ai_fill", "review", "lifecycle"]);
  });

  it.runIf(withCatalog)("rejects a missing worker in a five-worker response without downgrade", async () => {
    readResult(workflowSnapshot());
    readResult(telemetry(false));
    await expect(readAgentCenterSnapshot(scope)).resolves.toMatchObject({ success: false });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("returns scoped document totals independently of overlapping worker holds", async () => {
    readResult(workflowSnapshot());
    readResult(measured);
    await expect(readAgentCenterSnapshot(scope)).resolves.toMatchObject({
      success: true, data: { monitor: { business } },
    });
  });

  it.each([{ pendingRecovery: 170 }, { exceptions: -1 }, { rawReceipt: "private" }, { approved: 101 }])(
    "rejects malformed document totals without falling back to legacy telemetry (%o)", async invalid => {
      readResult(workflowSnapshot());
      readResult({ ...measured, business: { ...business, ...invalid } });
      await expect(readAgentCenterSnapshot(scope)).resolves.toMatchObject({ success: false });
      expect(rpc).toHaveBeenCalledTimes(2);
    },
  );

  it("never exposes aggregate telemetry as authority to control any worker", async () => {
    readResult(workflowSnapshot());
    readResult({ ...telemetry(), canControl: true });

    const result = await readAgentCenterSnapshot(scope);

    expect(rpc).toHaveBeenCalledTimes(2);
    if (result.success) {
      expect(result.data.monitor?.canControl).toBe(false);
    } else {
      expect(result.error).toMatch(/unavailable|denied/);
    }
  });

  it("rejects unexpected runtime fields instead of returning private source data", async () => {
    readResult(workflowSnapshot());
    const data = telemetry();
    readResult({ ...data, runtimes: data.runtimes.map(runtime => ({ ...runtime, sourcePath: "private fixture path" })) });

    await expect(readAgentCenterSnapshot(scope)).resolves.toEqual({
      success: false, error: "Agent center records are unavailable.",
    });
  });

  it.each([22, null])("does not return telemetry for an unauthorized projected scope (%s)", async branchId => {
    const workflow = workflowSnapshot();
    workflow.choices[0].branches.push({ id: 22, label: "Sibling Branch" });
    readResult(workflow);
    const data = telemetry();
    readResult({
      ...data,
      scopeCoverage: { scoped: 2, observed: 0 },
      scopeRuntimes: [...data.scopeRuntimes, { branchId, branchLabel: "Fixture Restricted Scope", runtimes: data.runtimes }],
    });

    const result = await readAgentCenterSnapshot(scope);

    expect(rpc).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
  });

  it("denies an explicit company-only queue to a branch-scoped viewer", async () => {
    readResult(workflowSnapshot());
    const result = await readAgentCenterSnapshot({ ...scope, companyOnly: true });

    expect(result).toEqual({ success: false, error: "Permission denied" });
    expect(rpc.mock.calls.every(([name]) => name !== "dms_agent_center_monitor")).toBe(true);
  });

  function asCompanyViewer() {
    vi.mocked(getAuthContext).mockResolvedValue({
      ...context,
      roleAssignments: context.roleAssignments?.map(assignment => ({ ...assignment, branchId: null })),
    });
  }

  function companyDashboard(data: unknown, error: { code: string } | null = null) {
    asCompanyViewer();
    readResult(workflowSnapshot());
    const monitor = telemetry();
    readResult({ ...monitor, scopeRuntimes: [{ branchId: null, branchLabel: "Company only", runtimes: monitor.runtimes }] });
    rpc.mockReturnValueOnce({ retry: () => ({ abortSignal: async () => ({ data, error }) }) });
    return readAgentCenterSnapshot({ ...scope, companyOnly: true });
  }

  const dashboard = {
    enabled: true, revision: "5", generation: "7", publishedGeneration: "6", observedAt: confirmedAt,
    attemptAt: confirmedAt, nextAt: confirmedAt, error: null,
    counts: { files: 21, folders: 3, reservedFiles: 4, pilotFiles: 2, otherItems: 0, bytes: 400 },
  };

  it("offers a permitted company scope without a company worker and keeps counts out of aggregate reads", async () => {
    asCompanyViewer();
    readResult(workflowSnapshot());
    readResult(telemetry());
    const result = await readAgentCenterSnapshot(scope);
    expect(result).toMatchObject({ success: true, data: { canViewCompanyScope: true } });
    if (result.success) expect(result.data.rootInventory).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("does not expose inventory in a branch or accept a dashboard injected by the legacy reader", async () => {
    readResult(workflowSnapshot(1, 11));
    readResult(telemetry());
    const result = await readAgentCenterSnapshot({ companyId: 1, branchId: 11 });
    expect(result).toMatchObject({ success: true, data: { canViewCompanyScope: false } });
    if (result.success) expect(result.data.rootInventory).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(2);
    readResult({ ...workflowSnapshot(), rootInventory: dashboard });
    await expect(readAgentCenterSnapshot(scope)).resolves.toMatchObject({ success: false });
  });

  it("returns only validated public counts and scan status from the company dashboard", async () => {
    const result = await companyDashboard(dashboard);
    expect(rpc).toHaveBeenNthCalledWith(3, "dms_hr_inventory_dashboard", { p_company: scope.companyId });
    expect(result.success && result.data.rootInventory).toEqual({
      enabled: true, observedAt: confirmedAt, delayed: false, refreshing: true,
      counts: { files: 21, folders: 3, reservedFiles: 4 },
    });
  });

  it("fails closed if dashboard access was revoked during the read", async () => {
    await expect(companyDashboard(dashboard, { code: "42501" })).resolves.toEqual({
      success: false, error: "Permission denied",
    });
  });

  it.each([
    { ...dashboard, rawPath: "not allowed" },
    { ...dashboard, counts: { ...dashboard.counts, reservedFiles: 22 } },
    { ...dashboard, observedAt: null },
    null,
  ])("keeps invalid or missing inventory out of the monitor", async data => {
    await expect(companyDashboard(data)).resolves.toMatchObject({ success: true, data: { rootInventory: null } });
  });

  it("accepts a discarded intake in the legacy snapshot without losing access to the monitor", async () => {
    readResult({ ...workflowSnapshot(), cases: [{
      id: "10000000-0000-4000-8000-000000000010", title: "Fixture", sessionCode: null, documentId: null, dmsNumber: null,
      stage: "validation", status: "discarded", discoveredAt: null, uploadedAt: null, startedAt: null, analysisFinishedAt: null,
      waitingSince: null, finishedAt: confirmedAt, updatedAt: confirmedAt,
    }] });
    readResult(telemetry());
    await expect(readAgentCenterSnapshot(scope)).resolves.toMatchObject({
      success: true, data: { cases: [{ status: "discarded" }] },
    });
  });

  it("keeps aggregate Workflow Map data out of an authorized company-only view", async () => {
    vi.mocked(getAuthContext).mockResolvedValue({
      ...context,
      roleAssignments: context.roleAssignments?.map(assignment => ({ ...assignment, branchId: null })),
    });
    const workflow = {
      ...workflowSnapshot(),
      totals: { filed: 4, duplicate: 0, review: 1, failed: 0 },
      checkpoint: { lastCheckedAt: confirmedAt, policyEnabled: true, paused: false },
      workerHeartbeatAt: confirmedAt,
      laneActivity: { intakeRunning: true, extractionRunning: true, reviewWaiting: true },
    };
    readResult(workflow);
    const data = telemetry();
    readResult({
      ...data,
      scopeRuntimes: [{ branchId: null, branchLabel: "Company only", runtimes: data.runtimes }],
    });

    const result = await readAgentCenterSnapshot({ ...scope, companyOnly: true });

    expect(rpc).toHaveBeenNthCalledWith(2, "dms_agent_center_monitor", expect.objectContaining({
      p_company: 1, p_branch: null, p_company_only: true,
    }));
    expect(result).toMatchObject({
      success: true,
      data: {
        scope: { ...scope, companyOnly: true },
        totals: { filed: null, duplicate: null, review: null, failed: null },
        checkpoint: null,
        laneActivity: { intakeRunning: false, extractionRunning: false, reviewWaiting: false },
      },
    });
    if (result.success) expect(result.data.workerHeartbeatAt).toBeUndefined();
  });

  it("rejects a concurrent specific branch and company-only selector before any RPC", async () => {
    await expect(readAgentCenterSnapshot({ companyId: 1, branchId: 11, companyOnly: true })).resolves.toEqual({
      success: false, error: "Invalid agent center criteria",
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects inconsistent aggregate scope coverage", async () => {
    readResult(workflowSnapshot());
    readResult({ ...telemetry(), scopeCoverage: { scoped: 2, observed: 1 } });

    const result = await readAgentCenterSnapshot(scope);

    expect(rpc).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
  });

  it("preserves the confirmed stale heartbeat alongside the recorded queue", async () => {
    readResult(workflowSnapshot());
    const data = telemetry();
    const heartbeatAt = "2026-12-04T07:00:00Z";
    const runtimes = data.runtimes.map(runtime => runtime.stage === "intake" ? {
      ...runtime, heartbeatAt, heartbeatStatus: "stale", queue: { ...runtime.queue, waiting: 3 },
    } : runtime);
    readResult({
      ...data, runtimes, scopeCoverage: { scoped: 1, observed: 1 },
      scopeRuntimes: [{ ...data.scopeRuntimes[0], runtimes }],
    });

    await expect(readAgentCenterSnapshot(scope)).resolves.toMatchObject({
      success: true,
      data: { monitor: { runtimes: [
        expect.objectContaining({ stage: "intake", heartbeatAt, heartbeatStatus: "stale" }),
        ...data.runtimes.slice(1),
      ] } },
    });
  });
});
