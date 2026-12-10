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
