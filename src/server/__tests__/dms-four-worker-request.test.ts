import { describe, expect, it } from "vitest";
import { authenticateDmsFourWorker, parseDmsFourWorkerCommand } from "@/server/dms-four-worker-request";

const command = {
  action: "claim", agent: "intake", companyId: 12, branchId: 34,
  serviceId: "intake-fixture", buildRevision: "fixture-revision",
};
const intake = {
  token: "intake_test_token_0123456789abcdef", companyId: 12, branchId: 34,
  serviceId: "intake-fixture", actorId: 7,
};
const review = {
  ...intake, token: "review_test_token_0123456789abcdef", actorId: 8,
  serviceId: "review-fixture",
};
const rawBindings = JSON.stringify({ intake, review });

function authenticated(overrides: Record<string, unknown> = {}, token: string | null = intake.token) {
  const parsed = parseDmsFourWorkerCommand({ ...command, ...overrides });
  if (!parsed) throw new Error("Synthetic worker command did not parse");
  return authenticateDmsFourWorker(parsed, token, rawBindings);
}

describe("DMS worker intake size boundaries", () => {
  const maximum = 50 * 1024 * 1024;
  const leased = { ...command, jobId: 19, fence: 1, controlVersion: 4 };
  function uploadCommands(byteCount: number) {
    const effect = { originalHash: "a".repeat(64), byteCount, mime: "application/pdf" };
    const request = {
      version: 1,
      operationId: "00000000-0000-4000-8000-000000000001",
      authUserId: "00000000-0000-4000-8000-000000000002",
      context: null,
      scope: { companyId: command.companyId, branchId: command.branchId },
      metadata: {
        original_filename: "fixture.pdf", mime_type: effect.mime,
        file_size_bytes: byteCount, sha256_hash: effect.originalHash,
      },
    };
    return [
      { ...leased, action: "begin_effect", checkDuplicate: true, effect },
      { ...leased, action: "intake_admit", request },
      { ...leased, action: "intake_ack", request, intakeId: 27 },
      { ...leased, action: "complete", outcome: "uploaded", receipt: effect, intakeId: 27 },
    ];
  }

  it.each([1, 3 * 1024 * 1024 + 1, maximum])("preserves evidence across intake for %i bytes", byteCount => {
    for (const payload of uploadCommands(byteCount)) expect(parseDmsFourWorkerCommand(payload)).toEqual(payload);
  });

  it.each([0, 1.5, maximum + 1])("rejects %s bytes at every upload step", byteCount => {
    for (const payload of uploadCommands(byteCount)) expect(parseDmsFourWorkerCommand(payload)).toBeNull();
  });
});

describe("DMS internal worker identity", () => {
  it("accepts the configured service token only for its exact stage, company, branch and service", () => {
    expect(authenticated()).toEqual(intake);
    expect(authenticated({ agent: "review", serviceId: review.serviceId }, review.token)).toEqual(review);
  });

  it.each([
    ["a sibling branch", { branchId: 35 }],
    ["another company", { companyId: 56 }],
    ["another service", { serviceId: "another-intake-worker" }],
    ["another stage with the same company and branch", { agent: "review", serviceId: review.serviceId }],
    ["an unconfigured stage", { agent: "ai_fill" }],
  ])("refuses the intake service token for %s", (_label, overrides) => {
    expect(authenticated(overrides)).toBeNull();
  });

  it("refuses missing and unrelated worker tokens", () => {
    expect(authenticated({}, null)).toBeNull();
    expect(authenticated({}, review.token)).toBeNull();
    expect(authenticated({}, "malformed")).toBeNull();
  });

  it("refuses unparseable bindings", () => {
    const parsed = parseDmsFourWorkerCommand(command);
    if (!parsed) throw new Error("Synthetic worker command did not parse");
    expect(authenticateDmsFourWorker(parsed, intake.token, "{")).toBeNull();
  });

  it("rejects unscoped commands, caller-selected actors and stage-incompatible operations", () => {
    expect(parseDmsFourWorkerCommand({ ...command, branchId: null })).toBeNull();
    expect(parseDmsFourWorkerCommand({ ...command, actorId: intake.actorId })).toBeNull();
    expect(parseDmsFourWorkerCommand({ ...command, action: "scan_claim", agent: "review" })).toBeNull();
    const lease = { jobId: 19, fence: 1, controlVersion: 4 };
    expect(parseDmsFourWorkerCommand({ ...command, ...lease, action: "begin_effect", agent: "review" })).toBeNull();
    expect(parseDmsFourWorkerCommand({
      ...command,
      ...lease,
      action: "complete",
      agent: "review",
      outcome: "held",
      receipt: {},
    })).toBeNull();
  });
});

describe("scheduled filing admission", () => {
  const lease = { ...command, agent: "review", serviceId: review.serviceId, action: "service_file",
    runId: "10000000-0000-4000-8000-000000000001", leaseToken: "20000000-0000-4000-8000-000000000002",
    controlVersion: 8 };
  it("requires the review binding and a complete cycle lease", () => {
    expect(parseDmsFourWorkerCommand(lease)).toEqual(lease);
    for (const change of [
      { agent: "intake" }, { agent: "ai_fill" }, { agent: "lifecycle" }, { runId: undefined },
      { controlVersion: -1 }, { leaseToken: "expired" }, { intakeId: 7 }, { allowDuplicate: true },
    ]) expect(parseDmsFourWorkerCommand({ ...lease, ...change })).toBeNull();
  });
});

describe("HR root intake binding", () => {
  const digest = "c".repeat(64);
  const pin = { intakeScopeSha256: digest, intakeSourceKey: "source_A" };
  const bindings = JSON.stringify({ intake: { ...intake, intakeScopeSha256: digest, sourceKey: "source_A" }, review });
  const authenticate = (fields: Record<string, unknown>, raw = bindings) => {
    const parsed = parseDmsFourWorkerCommand({ ...command, ...fields });
    return parsed && authenticateDmsFourWorker(parsed, intake.token, raw);
  };

  it("requires both the reviewed digest and ERP source key on every root claim or heartbeat", () => {
    for (const action of ["heartbeat", "claim", "scan_claim"]) {
      expect(authenticate({ ...pin, action })).toMatchObject({ actorId: 7 });
      expect(authenticate({ action })).toBeNull();
      expect(authenticate({ ...pin, action, intakeScopeSha256: "e".repeat(64) })).toBeNull();
      expect(authenticate({ ...pin, action, intakeSourceKey: "source_B" })).toBeNull();
      expect(authenticate({ ...pin, action }, rawBindings)).toBeNull();
    }
  });

  it("denies a partial binding and a scope asserted by a different worker", () => {
    expect(authenticate({ intakeSourceKey: "source_A" })).toBeNull();
    expect(authenticate({ intakeScopeSha256: digest })).toBeNull();
    const parsed = parseDmsFourWorkerCommand({ ...command, ...pin, agent: "review", serviceId: review.serviceId });
    expect(parsed && authenticateDmsFourWorker(parsed, review.token, bindings)).toBeNull();
  });
});

describe("Intake inventory observation contract", () => {
  const lease = "00000000-0000-4000-8000-000000000011";
  const row = {
    id: "a".repeat(64), parent: "b".repeat(64), kind: "file", version: "c".repeat(64),
    name: "d".repeat(64), bytes: 85_000_000,
  };
  const page = {
    operation: "page", lease, revision: "9007199254740993", terminal: false,
    cursor: "https://graph.microsoft.com/v1.0/drives/fixture/items/root/delta?$skiptoken=next",
    items: [row],
  };
  const retry = { operation: "retry", lease, revision: "0", error: "graph_http_429", retrySeconds: 60 };
  const parse = (observation: unknown, fields = {}) => parseDmsFourWorkerCommand({
    ...command, action: "inventory_observe", observation, ...fields,
  });

  it("accepts bounded pages, recovery and the separate inventory lease without converting revisions to numbers", () => {
    for (const observation of [
      { operation: "claim", lease }, { ...page, items: Array(600).fill(row) },
      { ...page, items: [{ ...row, kind: "deleted", parent: null, version: null, name: null, bytes: 0 }] },
      retry, { ...retry, operation: "resync", error: "graph_http_410", retrySeconds: 604800 },
    ]) expect(parse(observation)).toEqual({ ...command, action: "inventory_observe", observation });
  });

  it("rejects caller-selected authority, extra fields and non-Intake stages", () => {
    const claim = { operation: "claim", lease };
    for (const fields of [
      { agent: "review" }, { agent: "lifecycle" }, { agent: "ai_fill" }, { sourceKey: "unbound" },
      { actorId: 1 }, { runId: lease }, { controlVersion: 1 }, { jobId: 1, fence: 1 },
    ]) expect(parse(claim, fields)).toBeNull();
    for (const observation of [
      { ...claim, lease: "missing" }, { ...claim, sourceKey: "unbound" }, { ...claim, revision: "1" },
      { ...claim, operation: "execute" }, { ...claim, folder: "unbound" }, { ...page, revision: 1 },
      { ...page, revision: "01" }, { ...page, revision: "7".repeat(19) },
      { ...page, cursor: "https://fixture.invalid/delta?token=x" },
      { ...page, cursor: page.cursor + "x".repeat(12288) }, { ...page, items: Array(601).fill(row) },
      { ...retry, error: "arbitrary" }, { ...retry, retrySeconds: 0 }, { ...retry, retrySeconds: 604801 },
      { ...retry, operation: "resync" },
    ]) expect(parse(observation)).toBeNull();
  });

  it("admits only hashed metadata with valid file and parent references", () => {
    for (const fields of [
      { id: "raw" }, { name: "raw" }, { parent: "raw" }, { version: "raw" }, { raw: "omit" },
      { parent: null }, { version: null }, { bytes: -1 }, { bytes: 1.5 }, { kind: "other", parent: null },
    ]) expect(parse({ ...page, items: [{ ...row, ...fields }] })).toBeNull();
  });

  it("round trips bounded deep discoveries and scoped recovery flags on a fenced scan commit", () => {
    const scan = {
      ...command, action: "scan_commit", runId: lease, leaseToken: lease, controlVersion: 1,
      checkpoint: { mode: "inventory", deltaCursor: "opaque", fullInventoryIncomplete: true, retryInventory: true,
        folders: [{ id: "child", cursor: null, restarted: true }] },
      checkpointVersion: 1, more: true,
      changes: [{ kind: "file", id: "fixture", name: "file.pdf", mime: "application/pdf",
        version: "e:1", etag: "1", size: 42, ancestors: Array.from({ length: 300 }, (_, i) => "folder-" + i) }],
    };
    expect(parseDmsFourWorkerCommand(scan)).toEqual(scan);
    expect(parseDmsFourWorkerCommand({ ...scan, checkpoint: { ...scan.checkpoint, retryInventory: "true" } })).toBeNull();
    expect(parseDmsFourWorkerCommand({ ...scan, checkpoint: { ...scan.checkpoint,
      folders: [{ id: "child", cursor: null, restarted: 1 }] } })).toBeNull();
    expect(parseDmsFourWorkerCommand({ ...scan, changes: [{ ...scan.changes[0], ancestors: Array(301).fill("x") }] })).toBeNull();
  });

  it("keeps control observations on the fenced discovery and completion commands", () => {
    const scan = {
      ...command, action: "scan_commit", runId: lease, leaseToken: lease, controlVersion: 1,
      checkpoint: { mode: "inventory", deltaCursor: "", folders: [] }, checkpointVersion: 0, more: false,
      changes: ["unknown", "outside", "removed"].map(status => ({
        kind: "unavailable", id: "fixture", reason: "control_" + status + "_" + "e".repeat(64),
      })),
    };
    expect(parseDmsFourWorkerCommand(scan)).toEqual(scan);
    for (const reason of ["source_registered_control", "source_registered_control_effect_unconfirmed",
      "source_registered_control_original_retained"]) {
      const completion = { ...command, action: "complete", jobId: 1, fence: 1, controlVersion: 1,
        outcome: "held", receipt: { reason } };
      expect(parseDmsFourWorkerCommand(completion)).toEqual(completion);
    }
  });
});
