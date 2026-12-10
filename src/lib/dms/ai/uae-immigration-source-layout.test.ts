import { describe, expect, it } from "vitest";
import { detectIntakeSourceLayout, resolveSuggestedDocumentType } from "./classification-resolver";

const catalog = [
  { id: 1, type_code: "EMIRATES_ID" },
  { id: 2, type_code: "RESIDENCE_VISA" },
  { id: 3, type_code: "VISA" },
];

const residence = `UNITED ARAB EMIRATES
RESIDENCE
ID No.: 784-2000-0000000-0
Passport No.: P1234567
Issue Date: 10/01/2026
Expiry Date: 09/01/2028`;

const visitVisa = `United Arab Emirates
Visa
Visa Number: V00001234
Passport No.: P1234567
Valid until: 10/12/2026
Duration of stay: 60 days
Visa type: Tourism / Visit
Multiple
Supporting residence visa number: 00000555
Expiry Date: 19/01/2029`;

const familyEntry = `United Arab Emirates
Residence
Entry Permit
Entry Permit No.: E00001234
Passport No.: P1234567
Profession: Family
Family Sponsor
In-country residency steps follow entry`;

const identityCard = `United Arab Emirates
Resident Identity Card
ID No.: 784-2000-0000000-0
Card Number: 123456789
Issue Date: 10/01/2026
Expiry Date: 09/01/2028`;

describe("UAE immigration source layouts", () => {
  it.each([
    residence,
    residence.replace("RESIDENCE", "إقامة\nResidence Permit (permanent layout note follows)"),
    residence.replace("RESIDENCE", "Residence Permit / إقامة") + "\nOccupation: Wife",
  ])("uses the residence schema despite a proposed Emirates ID classification", (source) => {
    expect(resolveSuggestedDocumentType("EMIRATES_ID", catalog, source, 0.99)).toMatchObject({
      typeCode: "RESIDENCE_VISA", typeId: 2, source: "heuristic",
    });
  });

  it.each([visitVisa, familyEntry, familyEntry.replace("\nEntry Permit\n", "\neVisa - إذن دخول الكتروني\n")])("keeps UAE visit and residence-purpose entry permits in VISA", (source) => {
    expect(resolveSuggestedDocumentType("RESIDENCE_VISA", catalog, source, 0.99)).toMatchObject({
      typeCode: "VISA", typeId: 3, source: "heuristic",
    });
  });

  it("does not use identity-card or incidental residence wording to infer permit type", () => {
    expect(detectIntakeSourceLayout(identityCard)).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(residence.replace("RESIDENCE", "Attach a Residence Permit"))).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(residence + "\nCancellation of Residence Permit")).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(residence.replace("UNITED ARAB EMIRATES", "State of Qatar"))).toEqual({ state: "unresolved" });
  });

  it("holds mixed identity-card and immigration originals", () => {
    expect(detectIntakeSourceLayout(residence + "\n\f\n" + identityCard)).toEqual({ state: "conflict" });
    expect(detectIntakeSourceLayout(residence + "\n\f\n" + visitVisa)).toEqual({ state: "conflict" });
  });

  it("leaves the type unassigned when the verified residence profile is absent", () => {
    expect(resolveSuggestedDocumentType("EMIRATES_ID", [catalog[0]], residence, 0.99).typeId).toBeNull();
  });

  it("does not turn a partially readable UAE residence permit into an Emirates ID", () => {
    const partial = residence.split("\n").slice(0, 3).join("\n");
    for (const proposal of [null, "EMIRATES_ID", "UAE_ID"]) {
      expect(resolveSuggestedDocumentType(proposal, catalog, partial, 0.99)).toMatchObject({
        typeId: null, typeCode: null, overrideReason: expect.stringContaining("residence heading"),
      });
    }
    expect(resolveSuggestedDocumentType("EMIRATES_ID", catalog, identityCard, 0.99).typeId).toBe(1);
  });

  it("does not combine reference and validity fields from separate pages", () => {
    const split = residence.replace("Passport No.", "\fPassport No.");
    expect(detectIntakeSourceLayout(split)).toEqual({ state: "unresolved" });
    expect(resolveSuggestedDocumentType("EMIRATES_ID", catalog, split, 0.99).typeId).toBeNull();
    expect(detectIntakeSourceLayout(familyEntry.replace("Passport No.", "\fPassport No."))).toEqual({ state: "unresolved" });
  });

  it("holds separate residence originals and incomplete temporary work permits", () => {
    expect(detectIntakeSourceLayout(residence + "\f" + residence)).toEqual({ state: "conflict" });
    expect(detectIntakeSourceLayout(residence + "\fCancellation of Residence Permit")).toEqual({ state: "conflict" });
    expect(detectIntakeSourceLayout(residence + "\n\f\nTEMPORARY ELECTRONIC WORK PERMIT")).toEqual({ state: "conflict" });
  });

  it("does not let a holder reference override a weak proposal for a partial residence permit", () => {
    const source = residence.split("\n").slice(0, 3).join("\n");
    expect(resolveSuggestedDocumentType("VISA", catalog, source, 0.5).typeId).toBeNull();
  });
});
