import { describe, expect, it } from "vitest";
import { credentialRelationship } from "@/server/dms-four-lifecycle-relationship";

const passport = {
  holder: "SAMPLE HOLDER", birth: "1980-05-06", issuer: "IN", ref: "P100", instance: "P100",
  issue: "2020-03-04", expiry: "2030-03-04",
};
const card = { ...passport, issuer: "AE", ref: "784198000000001", instance: "C100" };
const later = { issue: "2029-02-03", expiry: "2039-02-03" };
const document = { issue_date: passport.issue, expiry_date: passport.expiry, expiry_tracking_override: null };
const renewal = {
  profile: "PASSPORT_COPY", prior: passport, former: passport.ref, document,
  candidate: { ...passport, ...later, ref: "P200", instance: "P200" },
} as const;
const replacement = {
  profile: "EMIRATES_ID", prior: card, former: null, document,
  candidate: { ...card, ...later, instance: "C200" },
} as const;

describe.each([renewal, replacement])("$profile credential comparison", pair => {
  const duplicate = { ...pair, candidate: pair.prior, former: null };

  it("recognizes identical issuance and a corroborated successor before the prior expiry", () => {
    expect(credentialRelationship(duplicate)).toBe("likely_duplicate");
    expect(credentialRelationship(pair)).toBe("renewal_candidate");
  });

  it.each([
    { holder: "OTHER" }, { issuer: "OTHER" }, { birth: "1981-05-06" }, { issue: null },
  ])("holds conflicting or incomplete source evidence %o", change => {
    for (const input of [pair, duplicate]) {
      expect(credentialRelationship({ ...input, candidate: { ...input.candidate, ...change } })).toBeNull();
    }
  });

  it("requires independently corroborated dates for both outcomes", () => {
    for (const input of [pair, duplicate]) {
      expect(credentialRelationship({ ...input, prior: { ...input.prior, issue: null } })).toBeNull();
      for (const change of [{ issue_date: null }, { issue_date: later.issue }, { expiry_date: later.expiry }]) {
        expect(credentialRelationship({ ...input, document: { ...document, ...change } })).toBeNull();
      }
    }
  });

  it("holds same-issuance date changes and renewals lacking two later dates", () => {
    for (const key of ["issue", "expiry"] as const) {
      expect(credentialRelationship({ ...duplicate, candidate: { ...duplicate.candidate, [key]: later[key] } })).toBeNull();
      expect(credentialRelationship({ ...pair, candidate: { ...pair.candidate, [key]: pair.prior[key] } })).toBeNull();
    }
    expect(credentialRelationship({ ...pair, document: { ...document, expiry_tracking_override: "disabled" } })).toBeNull();
  });
});

it("requires an explicit matching former passport and rejects self-reference", () => {
  for (const former of [null, "P300", renewal.candidate.ref]) {
    expect(credentialRelationship({ ...renewal, former })).toBeNull();
  }
  expect(credentialRelationship({ ...renewal, candidate: passport })).toBeNull();
});

it("holds changed Emirates ID series for both repeated and distinct cards", () => {
  for (const current of [card, replacement.candidate]) {
    expect(credentialRelationship({ ...replacement, candidate: { ...current, ref: "784198000000002" } })).toBeNull();
  }
});
