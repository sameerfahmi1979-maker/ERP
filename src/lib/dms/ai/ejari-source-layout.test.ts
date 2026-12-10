import { describe, expect, it } from "vitest";
import { detectIntakeSourceLayout, resolveSuggestedDocumentType } from "./classification-resolver";

describe("tenancy registration with an identity reference", () => {
  const identityCatalog = [
    { id: 10, type_code: "EMIRATES_ID" },
    { id: 45, type_code: "EJARI_CONTRACT" },
  ];
  const tenancyCertificate = [
    "Tenancy Contract",
    "Registration Certificate",
    "Real Estate",
    "Contract No. TEST-1",
    "Tenant",
    "Emirates ID Number 784-1990-1234567-1",
  ].join("\n");

  it("holds the EID proposal for catalog review without treating the certificate as Ejari", () => {
    for (const proposal of ["EMIRATES_ID", "UAE_ID"]) {
      expect(resolveSuggestedDocumentType(proposal, identityCatalog, tenancyCertificate, 0.99)).toMatchObject({
        typeCode: null, source: "none", overrideReason: expect.stringContaining("tenancy contract registration"),
      });
    }
    expect(resolveSuggestedDocumentType("EJARI_CONTRACT", identityCatalog, tenancyCertificate, 0.99).typeCode)
      .toBe("EJARI_CONTRACT");
  });

  it("overrides the EID proposal only for original-bound Ejari issuer and contract labels", () => {
    const verifiedEjari = `EJARI\nDubai Land Department\n${tenancyCertificate}`;
    expect(resolveSuggestedDocumentType("EMIRATES_ID", identityCatalog, verifiedEjari, 0.99)).toMatchObject({
      typeId: 45, typeCode: "EJARI_CONTRACT", source: "heuristic",
    });
    const mixed = `${verifiedEjari}\fUnited Arab Emirates\nResident Identity Card\nID Number`;
    expect(resolveSuggestedDocumentType("EJARI_CONTRACT", identityCatalog, mixed, 0.99)).toMatchObject({
      typeCode: null, source: "none",
    });
  });

  it("does not assemble the certificate fingerprint from different pages", () => {
    const separatePages = tenancyCertificate.replace("Real Estate", "\fReal Estate");
    expect(resolveSuggestedDocumentType("EMIRATES_ID", identityCatalog, separatePages, 0.99).typeCode)
      .toBe("EMIRATES_ID");
  });

  it("requires the exact catalog entry and holds a separate work permit", () => {
    const source = "EJARI\nDubai Land Department\n" + tenancyCertificate;
    expect(resolveSuggestedDocumentType("EMIRATES_ID", [identityCatalog[0]], source, 0.99).typeId).toBeNull();
    expect(detectIntakeSourceLayout(source + "\n\f\nTEMPORARY ELECTRONIC WORK PERMIT")).toEqual({ state: "conflict" });
  });

  it("recognizes Arabic issuer and contract labels on the same page only", () => {
    const source = "إيجاري\nدائرة الأراضي والأملاك\nعقد إيجار\nرقم العقد TEST-1";
    expect(detectIntakeSourceLayout(source)).toMatchObject({ state: "verified", code: "EJARI_CONTRACT" });
    expect(detectIntakeSourceLayout(source.replace("عقد إيجار", "\fعقد إيجار"))).toEqual({ state: "unresolved" });
  });
});
