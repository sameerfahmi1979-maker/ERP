import { randomBytes, randomUUID } from "node:crypto";
import { sealDmsMachineSession } from "@/server/dms-four-machine-session";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/internal/dms/agent-worker/route";
import { mobileAccessToken } from "@/lib/supabase/mobile-request";

// In-process, no sockets. Use the shipping worker client, controls, queue loop,
// ERP route, RBAC graph and filing reconciler. Simulate the DB, source, model
// and approval boundaries, including disconnects after a durable commit.
const db = vi.hoisted(() => ({
  server: vi.fn(), admin: vi.fn(), fill: vi.fn(), review: vi.fn(), compare: vi.fn(),
  approve: vi.fn(), attest: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: db.server }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: db.admin }));
vi.mock("@/server/dms-single-upload-admission", () => ({
  admitSingleUpload: vi.fn(), acknowledgeSingleUpload: vi.fn(),
}));
vi.mock("@/server/dms-four-ai-fill", () => ({ runDmsFourAiFill: db.fill }));
vi.mock("@/server/dms-four-review", () => ({ runDmsFourReview: db.review }));
vi.mock("@/server/dms-four-lifecycle", () => ({ evaluateDmsFourLifecycle: db.compare }));
vi.mock("@/server/numbered-ai-approval", () => ({ approveDmsFourNumberedIntake: db.approve }));
vi.mock("@/server/dms-intake-source-attestation", () => ({ verifyAndAttestIntakeSource: db.attest }));

const workerModule = pathToFileURL(resolve(process.env.DMS_TEST_WORKER_ROOT ?? process.cwd(),
  "workers/sharepoint-agent/dms-four-worker.mjs")).href;
const { readDmsFourWorkerConfig, createDmsFourWorkerClient, createDmsFourWorkerControl,
  runDmsFourQueueStep } = await import(/* @vite-ignore */ workerModule);
const stages = ["intake", "ai_fill", "review", "lifecycle"] as const;
type Stage = typeof stages[number];
type Args = Record<string, unknown>;
const scope = { companyId: 9101, branchId: 9111 };
const sourceHash = "a".repeat(64);
const profileRevision = "b".repeat(64);
const effect = { originalHash: sourceHash, byteCount: 50 * 1024 * 1024, mime: "application/pdf" };
const service = (stage: Stage) => "fixture-" + stage;
const buildRevision = "machine-integration";
const grants = {
  intake: ["upload", "preview"], ai_fill: ["upload", "preview", "review_ai"],
  review: ["view", "view.hr", "preview", "upload", "review_ai"], lifecycle: ["view", "preview"],
};
const ok = (data: unknown) => ({ data, error: null });

function fixture() {
  const actors = stages.map((stage, i) => ({
    stage, binding: {
      ...scope, serviceId: service(stage), actorId: 30 + i, authUserId: randomUUID(), token: randomUUID(),
      sourceKey: "synthetic", authMode: "machine-v1", buildRevision,
      ...(stage === "intake" && { intakeScopeSha256: "d".repeat(64) }),
    },
    revision: 1, paused: false, assignedCompany: scope.companyId,
    permissions: grants[stage].map(p => "dms.documents." + p),
  }));
  const bindings = Object.fromEntries(actors.map(a => [a.stage, a.binding]));
  vi.stubEnv("DMS_FOUR_WORKER_AUTH", "machine-v1");
  vi.stubEnv("DMS_FOUR_WORKER_BINDINGS", JSON.stringify(bindings));
  vi.stubEnv("DMS_FOUR_SERVICE_FILING", "enabled");
  vi.stubEnv("DMS_MACHINE_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  const sessions = actors.map(({ stage, binding }) => {
    const sessionId = randomUUID();
    const claims = { sub: binding.authUserId, session_id: sessionId, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 };
    const accessToken = "test." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".test";
    const sealed = sealDmsMachineSession({ ...binding, agent: stage }, sessionId, { accessToken, refreshToken: randomUUID() });
    return { accessToken, lease: { sessionId, sealed, revision: 1, refresh: false } };
  });
  const current = () => {
    const actor = actors[sessions.findIndex(s => s.accessToken === mobileAccessToken())];
    if (!actor) throw Error("Out-of-scope session");
    return actor;
  };
  const queue = new Map<Stage, Args>();
  const history: Args[] = [];
  const cycles: Args[] = [];
  const serviceCalls: string[] = [];
  const errors: string[] = [];
  const fault = { stale: false, lose: "", duplicate: false, officerEdit: false };
  const operationId = randomUUID();
  const claim = { typeId: 12, intakeId: 10, resultId: 11, operationId, fence: 2, sourceHash, profileRevision };
  const receipt = {
    documentId: 13, documentNo: "SYNTHETIC-13", upload_session_id: 10, operation_id: operationId,
    approve_run_id: 14, file_id: 15, completed: true, replayed: true,
  };
  let committed = false;
  const enqueue = (stage: Stage) => queue.set(stage, {
    jobId: 100 + stages.indexOf(stage), fence: 2, operationId: randomUUID(), originalHash: sourceHash,
    intakeId: 10, resultId: stage === "ai_fill" ? null : 11,
  });
  enqueue("intake");
  db.fill.mockResolvedValue({ status: "review_pending", resultId: 11, profileRevision, extractionRevision: "v1" });
  db.review.mockResolvedValue({ status: "verified", reasons: [], reviewId: 88 });
  db.compare.mockResolvedValue({ outcome: "clear", reason: "lifecycle_no_current_scoped_comparison_match" });
  db.attest.mockResolvedValue({
    plan: { actorId: bindings.review.actorId, source: { id: 10, owner: bindings.intake.actorId,
      company: scope.companyId, branch: scope.branchId, size: effect.byteCount, sha256: sourceHash } },
    proof: { size: effect.byteCount, sha256: sourceHash },
  });
  db.approve.mockImplementation(async () => {
    committed = true;
    throw Error("Lost native write response");
  });
  function actorRpc(name: string, args: Args) {
    const { stage, binding } = current();
    if (name === "dms_four_prepare_intake_upload" && stage === "intake") {
      return fault.duplicate ? { status: "duplicate", reason: "intake_exact_existing_intake" } : { status: "authorized" };
    }
    if (stage !== "review") throw Error("Unexpected actor");
    serviceCalls.push(name);
    switch (name) {
      case "dms_four_claim_service_filing":
        if (!history.some(r => r.p_outcome === "accepted") || !history.some(r => r.p_outcome === "clear")) return null;
        return { ...claim, receiptOnly: committed, release: {
          subjectLinkMode: "deferred", reviewRevision: "dms-intake-review/4",
          validFrom: "2020-01-01T00:00:00Z", expiresAt: null,
          serviceContract: {
            ...scope, ...claim, authorization: "standing", policyRevision: 1, worker: binding.serviceId,
            controlVersion: args.p_control_version, runId: args.p_run, batchId: randomUUID(), evidenceDigest: "c".repeat(64),
            action: "file", typeCode: "OTHER", adapter: "dms-machine-verification/1",
          },
        } };
      case "dms_four_read_filing_receipt": return committed && args.p_operation === operationId ? receipt : null;
      case "dms_four_ack_service_filing": return committed && args.p_operation === operationId;
      case "dms_four_read_filing_input": return {
        uploadSessionId: 10, aiResultId: 11, documentTypeId: 12,
        title: fault.officerEdit && db.attest.mock.calls.length > 0 ? "Revised by officer" : "Synthetic certificate",
        owningCompanyId: scope.companyId, owningBranchId: scope.branchId, confidentialityLevel: "hr",
        links: [], tagIds: [9], metadataValues: [], allowDuplicate: false,
      };
      case "dms_four_confirm_filing": return args.p_operation === operationId && args.p_fence === claim.fence;
      default: throw Error(name);
    }
  }
  db.server.mockImplementation(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: current().binding.authUserId } } }) },
    rpc: (name: string, args: Args) => name === "f03_current_session_valid" ? ok(true) : {
      retry: () => name === "dms_four_prepare_intake_upload"
        ? { abortSignal: () => ok(actorRpc(name, args)) } : ok(actorRpc(name, args)),
    },
  }));
  function queueRpc(name: string, args: Args) {
    const { stage, binding, revision, paused } = current();
    if (args.p_worker !== binding.serviceId || args.p_company !== scope.companyId || args.p_branch !== scope.branchId) {
      throw Error("Wrong worker scope");
    }
    if (name === "dms_r3_source_authorized") return stage === "intake" && args.p_source === binding.sourceKey;
    if (args.p_stage !== stage) throw Error("Wrong worker stage");
    const job = queue.get(stage);
    switch (name) {
      case "dms_pipeline_agent_schedule":
        if (args.p_action === "finish") { cycles.push(args); return true; }
        if (args.p_action !== "heartbeat") throw Error("Unknown schedule request");
        return { enabled: true, paused, revision, acknowledgedRevision: revision, workerBound: true,
          workerBuild: buildRevision, mode: "recommend" };
      case "dms_agent_queue_claim": return job ?? null;
      case "dms_agent_queue_lease": return !!job;
      case "dms_agent_queue_job": return fault.stale ? { ...job, fence: 3 } : job;
      case "dms_agent_queue_finish":
        if (!job || job.jobId !== args.p_job || job.fence !== args.p_fence || args.p_control_version !== revision) return false;
        queue.delete(stage);
        history.push(args);
        if (args.p_outcome === "uploaded") enqueue("ai_fill");
        if (args.p_outcome === "filled") { enqueue("review"); enqueue("lifecycle"); }
        return true;
      default: throw Error(name);
    }
  }
  db.admin.mockImplementation(() => ({
    rpc(name: string, args: Args) {
      if (name === "dms_machine_take_session") {
        const index = actors.findIndex(a => a.stage === args.p_stage && a.binding.authUserId === args.p_uid);
        return { retry: () => ok(sessions[index]?.lease) };
      }
      if (name !== "erp_current_auth_graph") return { retry: () => ok(queueRpc(name, args)) };
      const { stage, binding, permissions, assignedCompany } = current();
      return ok({
        profile: { id: binding.actorId, auth_user_id: binding.authUserId, status: "active", must_change_password: false,
          owner_company_id: scope.companyId, branch_id: scope.branchId },
        assignments: [{ role_id: 1, owner_company_id: assignedCompany, branch_id: scope.branchId }],
        roles: [{ id: 1, role_code: "dms_" + stage + "_worker" }],
        links: permissions.map((_, i) => ({ role_id: 1, permission_id: i + 1 })),
        permissions: permissions.map((permission_code, i) => ({ id: i + 1, permission_code })),
      });
    },
  }));
  function worker(stage: Stage, build = buildRevision) {
    const actor = actors[stages.indexOf(stage)];
    const { binding } = actor;
    const env = {
      DMS_FOUR_WORKER_AUTH: "machine-v1", DMS_FOUR_WORKER_AUTH_USER_ID: binding.authUserId,
      DMS_FOUR_WORKER_SERVICE_ID: binding.serviceId, DMS_FOUR_WORKER_BUILD_REVISION: build,
      DMS_FOUR_WORKER_COMPANY_ID: String(scope.companyId), DMS_FOUR_WORKER_BRANCH_ID: String(scope.branchId),
      DMS_FOUR_WORKER_ERP_ORIGIN: "http://127.0.0.1", DMS_FOUR_WORKER_TOKEN: binding.token,
      ...(stage === "intake" && {
        DMS_FOUR_INTAKE_SCOPE: "hr_root", DMS_FOUR_INTAKE_SOURCE_KEY: binding.sourceKey,
        DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: "e".repeat(64),
        DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify({ intakeScope: "hr_root", intakeScopeSha256: binding.intakeScopeSha256 }),
      }),
    };
    const signal = new AbortController().signal;
    const transport = createDmsFourWorkerClient(readDmsFourWorkerConfig(env, "dms_" + stage), {
      signal, assertIntakeScope: () => undefined,
      async fetcher(url: URL, init: RequestInit) {
        const response = await POST(new Request(url, init));
        const command = JSON.parse(String(init.body));

        if (fault.lose === stage + "/" + command.action && response.ok) {
          fault.lose = "";
          throw Error("Lost ERP response");
        }
        return response;
      },
    });
    const control = createDmsFourWorkerControl(transport, build);
    return {
      actor, transport,
      async tick() {
        await control.heartbeat();
        const revision = await control.begin();
        if (revision === undefined) return "paused";
        try {
          const lease = { controlVersion: revision, runId: randomUUID(), leaseToken: randomUUID() };
          const { processed } = await runDmsFourQueueStep({
            request: control.request, signal, agent: stage, env,
            cycle: stage === "intake" ? null : { trigger: "scheduled", remaining: 1, lease },
            reportRetry: (e: Error) => errors.push(e.message),
            intake: stage === "intake" ? async ({ beginEffect }: { beginEffect: (value: Args) => Promise<Args> }) => {
              const reserved = await beginEffect(effect);
              if (reserved.status === "duplicate") return { outcome: "duplicate", receipt: { reason: reserved.reason } };
              return { outcome: "uploaded", intakeId: 10, receipt: effect };
            } : undefined,
          });
          return processed;
        } finally {
          control.end();
        }
      },
    };
  }
  return { worker, history, cycles, errors, serviceCalls, fault, enqueue };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("machine workers through the ERP route", () => {
  it("drains a synthetic handoff while Review pauses, restarts and reconciles lost write and transport responses", async () => {
    const { worker, history, cycles, errors, serviceCalls, fault } = fixture();
    const [intake, fill, review, lifecycle] = stages.map(s => worker(s));
    review.actor.paused = true;
    expect(await Promise.all([intake.tick(), review.tick()])).toEqual([true, "paused"]);
    fault.lose = "ai_fill/execute";
    expect(await fill.tick()).toBeUndefined();
    expect(await Promise.all([worker("ai_fill").tick(), lifecycle.tick(), review.tick()])).toEqual([false, true, "paused"]);
    expect(db.fill).toHaveBeenCalledOnce();
    expect(db.fill.mock.calls[0][0]).toMatchObject({ sourceSha256: sourceHash, uploadSessionId: 10 });
    expect(db.compare.mock.calls[0][1]).toMatchObject({ originalHash: sourceHash, resultId: 11, intakeId: 10 });
    expect(db.approve).not.toHaveBeenCalled();
    review.actor.paused = false;
    review.actor.revision++;
    fault.lose = "review/service_file";
    expect(await review.tick()).toBe(true);
    expect(cycles.at(-1)).toMatchObject({ p_stage: "review", p_success: false });
    expect(db.approve).toHaveBeenCalledOnce();
    expect(db.review.mock.calls[0][1]).toMatchObject({ sourceHash, resultId: 11, sessionId: 10 });
    expect(await worker("review").tick()).toBe(false);
    expect(cycles.at(-1)).toMatchObject({ p_stage: "review", p_success: true });
    expect(db.approve).toHaveBeenCalledOnce();
    expect(db.approve.mock.calls[0][0]).toMatchObject({ links: [], tagIds: [9], allowDuplicate: false });
    expect(serviceCalls.slice(-3)).toEqual(["dms_four_claim_service_filing", "dms_four_read_filing_receipt", "dms_four_ack_service_filing"]);
    expect(history.map(r => [r.p_stage, r.p_outcome])).toEqual([
      ["intake", "uploaded"], ["ai_fill", "filled"], ["lifecycle", "clear"], ["review", "accepted"],
    ]);
    expect(history[0]).toMatchObject({ p_intake: 10, p_receipt: effect });
    expect(history[1]).toMatchObject({ p_intake: 10, p_result: 11, p_profile_revision: profileRevision });
    expect(errors).toEqual(["dms_four_worker_transport_unconfirmed"]);
  });

  it("allows concurrent review and comparison but rejects stale fences before either business action", async () => {
    const { worker, errors, fault, enqueue, serviceCalls } = fixture();
    enqueue("review");
    enqueue("lifecycle");
    fault.stale = true;
    const run = () => Promise.all([worker("review").tick(), worker("lifecycle").tick()]);
    expect(await run()).toEqual([undefined, undefined]);
    expect(errors).toEqual(Array(2).fill("dms_four_worker_claim_superseded"));
    expect(db.review).not.toHaveBeenCalled();
    expect(db.compare).not.toHaveBeenCalled();
    expect(serviceCalls).toEqual([]);
    fault.stale = false;
    expect(await run()).toEqual([true, true]);
    expect(db.review).toHaveBeenCalledOnce();
    expect(db.compare).toHaveBeenCalledOnce();
  });

  it("stops before numbering when an officer changes the reviewed title during source verification", async () => {
    const { worker, fault, enqueue, serviceCalls } = fixture();
    fault.officerEdit = true;
    enqueue("lifecycle");
    enqueue("review");
    expect(await worker("lifecycle").tick()).toBe(true);
    expect(await worker("review").tick()).toBe(true);
    expect(db.attest).toHaveBeenCalledOnce();
    expect(serviceCalls.filter(name => name === "dms_four_read_filing_input")).toHaveLength(2);
    expect(serviceCalls).not.toContain("dms_four_confirm_filing");
    expect(db.approve).not.toHaveBeenCalled();
  });

  it("records a provider uncertainty as a hold without dispatching Review or retrying Fill", async () => {
    const { worker, history, enqueue } = fixture();
    const reason = "native_provider_outcome_unconfirmed";
    db.fill.mockResolvedValueOnce({ status: "held", reason });
    enqueue("ai_fill");
    expect(await worker("ai_fill").tick()).toBe(true);
    expect(history).toMatchObject([{ p_stage: "ai_fill", p_outcome: "held", p_receipt: { reason } }]);
    expect(await Promise.all([worker("ai_fill").tick(), worker("review").tick()])).toEqual([false, false]);
    expect(db.fill).toHaveBeenCalledOnce();
    expect(db.review).not.toHaveBeenCalled();
    expect(db.approve).not.toHaveBeenCalled();
  });

  it("skips an exact duplicate at the 50 MiB admission boundary without starting Fill", async () => {
    const { worker, history, fault } = fixture();
    fault.duplicate = true;
    expect(await worker("intake").tick()).toBe(true);
    expect(await worker("ai_fill").tick()).toBe(false);
    expect(history).toMatchObject([{ p_outcome: "duplicate", p_receipt: { reason: "intake_exact_existing_intake" } }]);
    expect(db.fill).not.toHaveBeenCalled();
  });

  it.each(stages)("rejects superseded builds, wrong company and revoked preview access for %s", async stage => {
    const { worker, history } = fixture();
    const live = worker(stage);
    const denied = async (client: typeof live) => {
      await expect(client.transport("heartbeat")).rejects.toThrow("dms_four_worker_binding_refused");
    };
    await denied(worker(stage, "retired"));
    await expect(live.transport("heartbeat")).resolves.toMatchObject({ workerBound: true });
    live.actor.assignedCompany++;
    await denied(live);
    live.actor.assignedCompany--;
    live.actor.permissions = live.actor.permissions.filter(p => p !== "dms.documents.preview");
    await denied(live);
    expect(history).toEqual([]);
  });
});
