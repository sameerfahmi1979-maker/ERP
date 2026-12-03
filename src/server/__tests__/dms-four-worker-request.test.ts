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
