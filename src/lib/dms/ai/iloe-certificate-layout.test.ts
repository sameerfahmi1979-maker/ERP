import { describe, expect, it } from "vitest";
import { resolveSuggestedDocumentType } from "./classification-resolver";
import { hasIloeCertificateLayout } from "./iloe-certificate-layout";

const certificate = [
  "Involuntary Loss of Employment",
  "Insurance Certificate",
  "Insurance Certificate Number",
  "SYNTHETIC-0001",
].join("\n");

const invoice = [
  "Tax Invoice",
  "Involuntary Loss of Employment premium",
  "Insurance Certificate Number",
  "SYNTHETIC-0001",
].join("\n");

const types = [
  { id: 6, type_code: "INSURANCE_CERTIFICATE", name_en: "Insurance Certificate" },
  { id: 114, type_code: "ILOE_CERTIFICATE", name_en: "ILOE Certificate" },
  { id: 134, type_code: "INVOICE", name_en: "Invoice" },
];

describe("Involuntary Loss of Employment certificate classification", () => {
  it("uses the dedicated catalog type for a certificate with a supporting invoice", () => {
    for (const separator of ["\n", "\f"]) {
      expect(resolveSuggestedDocumentType("INSURANCE_CERTIFICATE", types, certificate + separator + invoice, 0.99))
        .toMatchObject({ typeCode: "ILOE_CERTIFICATE", typeId: 114, source: "heuristic" });
    }
  });

  it("keeps a plain tax invoice and an invoice-first packet distinct from the certificate", () => {
    expect(hasIloeCertificateLayout(invoice)).toBe(false);
    expect(hasIloeCertificateLayout(`${invoice}\n${certificate}`)).toBe(false);
    expect(resolveSuggestedDocumentType("INVOICE", types, invoice).typeCode).toBe("INVOICE");
  });

  it("requires the scheme, document heading and certificate number label from the same section", () => {
    expect(hasIloeCertificateLayout("Insurance Certificate\nInsurance Certificate Number")).toBe(false);
    expect(hasIloeCertificateLayout("Involuntary Loss of Employment\nInsurance Certificate")).toBe(false);
    expect(hasIloeCertificateLayout("Involuntary Loss of Employment\fInsurance Certificate\nInsurance Certificate Number"))
      .toBe(false);
  });

  it("asks for catalog review when the verified certificate type is unavailable", () => {
    expect(resolveSuggestedDocumentType("INSURANCE_CERTIFICATE", [types[0]], certificate))
      .toMatchObject({ typeCode: null, typeId: null, source: "none" });
  });

  it("holds an additional identity credential even when the scheme is unambiguous", () => {
    const mixed = certificate + "\fUnited Arab Emirates\nResident Identity Card";
    expect(resolveSuggestedDocumentType("ILOE_CERTIFICATE", types, mixed, 0.99).typeId).toBeNull();
  });
});
