import { policy } from "./recurring-policy.fixture";
import { describe, expect, it } from "vitest";
import { recurringAuthorizationSchema } from "@/lib/dms/recurring-authorization";

// Synthetic native service policy. The database derives the publication and actor.
const operation = "11111111-1111-4111-8111-111111111111";
const issue = { intent: "issue", operation, policy };
const revoke = { intent: "revoke", operation, revision: 17 };

function reject(input: unknown) {
  expect(recurringAuthorizationSchema.safeParse(input).success).toBe(false);
}

describe("recurring DMS service authorization", () => {
  it.each(["emirates-id/L3", "emirates-id/L3-scan", "emirates-id/L3-scan-unlinked"])(
    "preserves the native evidence and exact timestamps for %s", layout => {
      const request = { ...issue, policy: { ...policy, layout } };
      expect(Object.keys(request.policy)).toHaveLength(31);
      expect(recurringAuthorizationSchema.parse(request)).toStrictEqual(request);
    },
  );

  it("revokes only the identified revision", () => {
    expect(recurringAuthorizationSchema.parse(revoke)).toStrictEqual(revoke);
    reject({ ...revoke, policy });
    reject({ ...revoke, policy: null });
    reject({ ...issue, revision: 17 });
    reject({ ...revoke, intent: "replace" });
    reject({ intent: "revoke", operation });
    reject({ intent: "issue", operation });
  });

  it("preserves an expired original for the database to distinguish replay from new issuance", () => {
    const replay = { ...issue, policy: { ...policy, expiresAt: "2020-01-01T00:00:00Z" } };
    expect(recurringAuthorizationSchema.parse(replay)).toStrictEqual(replay);
  });

  it("distinguishes the native integer dataset revision from a bigint policy revision", () => {
    reject({ ...issue, policy: { ...policy, datasetRevision: 2 ** 31 } });
    const request = { ...revoke, revision: Number.MAX_SAFE_INTEGER };
    expect(recurringAuthorizationSchema.parse(request)).toStrictEqual(request);
  });

  it.each([issue, revoke])("requires an operation UUID and rejects caller authority for $intent", request => {
    for (const invalid of [undefined, null, "", "not-a-uuid", operation + "0"]) {
      reject({ ...request, operation: invalid });
    }
    reject({ ...request, ownerId: 61 });
  });

  it("requires every native field and forbids supplied approval or per-original evidence", () => {
    for (const key of Object.keys(policy)) {
      const reduced = Object.fromEntries(Object.entries(policy).filter(([field]) => field !== key));
      expect(recurringAuthorizationSchema.safeParse({ ...issue, policy: reduced }).success, key).toBe(false);
    }
    for (const extra of [{ globalFilingPolicy: {} }, { publisherId: 61 }, { intakeId: 49 }, { approved: true }]) {
      reject({ ...issue, policy: { ...policy, ...extra } });
    }
  });

  it.each([
    { schemaVersion: "dms-service/2" }, { action: "new_filing" }, { subjectLinkMode: "required" },
    { authorization: "evaluated_original" }, { reviewVersion: "dms-intake-review/2" },
    { preparationPromptVersion: "dms-preparation/2" }, { promptVersion: policy.preparationPromptVersion },
    { layout: "passport/L3" }, { layout: "emirates-id/L3-scan-extra" }, { layout: "emirates-id/l3" },
    { workerId: policy.noticeOfficerId }, { workerService: "review/unit" }, { workerService: "a".repeat(129) },
    { pipelineRevision: " " }, { providerModel: "a".repeat(161) }, { rulesVersion: "bad\0revision" },
  ])("rejects unsupported policy values %j", patch => {
    reject({ ...issue, policy: { ...policy, ...patch } });
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, "1", null])(
    "rejects invalid identifiers and revisions (%s) without coercion", value => {
      reject({ ...revoke, revision: value });
      for (const key of ["companyId", "branchId", "typeId", "workerId", "noticeOfficerId", "datasetId",
        "datasetRevision", "evaluationId", "fillProviderId", "reviewProviderId"]) {
        reject({ ...issue, policy: { ...policy, [key]: value } });
      }
    },
  );

  it.each(["scopeBindingSha256", "sourceRootSha256", "profileRevision", "datasetSha256", "rulesHash", "schemaHash"])(
    "requires a full lowercase SHA-256 digest for %s", key => {
      for (const value of ["a".repeat(63), "A".repeat(64), "g".repeat(64), "0".repeat(65)]) {
        reject({ ...issue, policy: { ...policy, [key]: value } });
      }
    },
  );

  it.each(["expiresAt", "fillProviderRevision", "reviewProviderRevision"])(
    "requires a finite zoned timestamp for %s", key => {
      for (const value of ["infinity", "2099-01-02", "2099-01-02T04:00:00", "2099-02-30T00:00:00Z", 1]) {
        reject({ ...issue, policy: { ...policy, [key]: value } });
      }
    },
  );
});
