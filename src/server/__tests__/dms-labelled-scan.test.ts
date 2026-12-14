import { expect, it, vi } from "vitest";
import { labelledWitnesses, passportMrzWitnesses, readLabelledScan } from "../dms-labelled-scan";

vi.mock("server-only", () => ({}));
const labels = [
  { fieldCode: "permit", labelEn: "Permit number", labelAr: "رقم التصريح", aiPossibleLabelsEn: ["Permit ID"] },
  { fieldCode: "expiry_date", labelEn: "Valid until" },
];
const review = [
  { fieldCode: "permit", value: "٠١٢٣", sourceSnippet: "رقم التصريح: ٠١٢٣" },
  { fieldCode: "expiry_date", value: "2027-07-30", sourceSnippet: "Valid until: 2027-07-30" },
];
it("corroborates independently observed labels on different pages, preserving Arabic digits", () => {
  expect(labelledWitnesses(["Permit\nرقم التصريح: ٠١٢٣", "Valid until: 2027-07-30"], labels, review))
    .toEqual({ permit: { value: "٠١٢٣", page: 1, line: 2 }, expiry_date: { value: "2027-07-30", page: 2, line: 1 } });
});
it("rejects repetition, alternatives, partial matches and swapped date meanings", () => {
  for (const line of ["رقم التصريح: ٠١٢٣٤", "رقم التصريح: ٠١٢٣\nPermit ID: OTHER", "رقم التصريح: 123",
    "Valid from: 2027-07-30", "Valid until: 2027-07-30 possibly", "٠١٢٣"]) {
    expect(labelledWitnesses([line], labels, review)).toEqual({});
  }
});
it("rejects a label shared by two roles and a snippet that only gives the value", () => {
  const dates = ["Valid until: 2027-07-30"];
  expect(labelledWitnesses(dates, [...labels, { fieldCode: "passport_expiry", labelEn: "Valid until" }], review)).toEqual({});
  expect(labelledWitnesses(dates, labels, [{ ...review[1], sourceSnippet: review[1].value }])).toEqual({});
});
it("accepts two printed labels for one field and keeps Arabic spelling and digit forms", () => {
  const caption = "\u200fرَقــم التصريح / Permit ID";
  const line = caption + ": ٠٠۱/٠٧";
  const fields = [{ fieldCode: "permit", value: "٠٠۱/٠٧", sourceSnippet: line }];
  expect(labelledWitnesses([line], labels, fields)).toEqual({ permit: { value: "٠٠۱/٠٧", page: 1, line: 1 } });
  expect(labelledWitnesses([line], labels, [{ ...fields[0], value: "001/07" }]))
    .toEqual({ permit: { value: "001/07", raw: "٠٠۱/٠٧", page: 1, line: 1 } });
  expect(labelledWitnesses([line], labels, [{ ...fields[0], value: "001/07", sourceSnippet: caption + ": 001/07" }]))
    .toEqual({});
  for (const value of ["1/07", "٠٠۱\\٠٧", "۱/٠٧", "001-07"]) {
    expect(labelledWitnesses([line], labels, [{ ...fields[0], value }])).toEqual({});
  }
  expect(labelledWitnesses([line], labels, [...fields, ...fields])).toEqual({});
  expect(labelledWitnesses([line], [...labels, { fieldCode: "serial", labelEn: "Serial", labelAr: "رقم التصريح" }], fields)).toEqual({});
});
it("keeps holder and sponsor, Arabic and English printed names separate", () => {
  const fields = [
    { fieldCode: "name_ar", value: "ليلى حَسَن", sourceSnippet: "الاسم: ليلى حَسَن" },
    { fieldCode: "name_en", value: "Laila Hasan", sourceSnippet: "Name: Laila Hasan" },
  ];
  const defs = [
    { fieldCode: "name_ar", labelEn: "Name in Arabic", labelAr: "الاسم" },
    { fieldCode: "name_en", labelEn: "Name" },
    { fieldCode: "sponsor", labelEn: "Sponsor", labelAr: "الكفيل" },
  ];
  const page = fields.map(field => field.sourceSnippet).join("\n") + "\nالكفيل: شركة المثال";
  expect(labelledWitnesses([page], defs, fields)).toEqual({
    name_ar: { value: "ليلى حَسَن", page: 1, line: 1 },
    name_en: { value: "Laila Hasan", page: 1, line: 2 },
  });
  for (const caption of ["Name / الاسم", "الكفيل | Name", "Name / مجهول", "Name"]) {
    const value = caption === "Name" ? "Laila \u202eHasan" : "Laila Hasan";
    const line = caption + ": " + value;
    expect(labelledWitnesses([line], defs, [{fieldCode: "name_en", value, sourceSnippet: line}])).toEqual({});
  }
});
it("requires explicit date roles and an exact quotation to corroborate an ISO value", () => {
  const defs = [{ fieldCode: "expiry_date", labelEn: "Valid until", labelAr: "تاريخ الانتهاء", fieldType: "date" }];
  const sourceSnippet = "Valid until / تاريخ الانتهاء: ٣٠ يوليو ٢٠٢٧";
  const fields = [{ ...review[1], sourceSnippet }];
  expect(labelledWitnesses([sourceSnippet], defs, fields)).toEqual({
    expiry_date: { value: "2027-07-30", raw: "٣٠ يوليو ٢٠٢٧", page: 1, line: 1 },
  });
  for (const line of ["تاريخ الانتهاء: ٣٠ يوليو ٢٠٢٧", "تاريخ الإصدار: ٣٠ يوليو ٢٠٢٧", "تاريخ الانتهاء: ١٠/٠٧/٢٠٢٧"]) {
    expect(labelledWitnesses([line], defs, fields)).toEqual({});
  }
});
it("binds a bilingual stacked caption to its quoted value on the same page only", () => {
  const quote = "رقم التصريح / Permit ID:\n٠١٢٣";
  const observed = [{ ...review[0], sourceSnippet: quote }];
  expect(labelledWitnesses(["cover", quote], labels, observed)).toEqual({
    permit: { value: "٠١٢٣", page: 2, line: 2 },
  });
  for (const pages of [quote.split("\n"), [quote + "\nPermit ID: 99"], [quote + "\n" + quote],
    [quote.replace("٠١٢٣", "٠١٢٣٤")], [quote.replace("\n", "\n\n")]]) {
    expect(labelledWitnesses(pages, labels, observed)).toEqual({});
  }
  expect(labelledWitnesses([quote], labels, [{ ...observed[0], sourceSnippet: "٠١٢٣" }])).toEqual({});
  expect(labelledWitnesses(["Permit ID\nValid until"], labels,
    [{ fieldCode: "permit", value: "Valid until", sourceSnippet: "Permit ID\nValid until" }])).toEqual({});
});

it("binds a complete fixed-width quoted row to a single physical page", () => {
  const field = { fieldCode: "permit", value: "TEST-123", sourceSnippet: "Permit ID   TEST-123" };
  expect(labelledWitnesses(["cover", "Header\n" + field.sourceSnippet], labels, [field]))
    .toEqual({ permit: { page: 2, line: 2, value: field.value } });
  for (const row of ["Permit ID TEST-123", "Permit ID   TEST-123   9", "Permit ID   TEST-123\nPermit ID: other"]) {
    expect(labelledWitnesses([row], labels, [{ ...field, sourceSnippet: row }])).toEqual({});
  }
});

it("checks a unique TD3 passport zone without overriding a labelled conflict or inferring a century", () => {
  const first = "P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<";
  const second = "L898902C36UTO7408122F1204159ZE184226B<<<<<10";
  const page = first + "\n" + second;
  const fields = [
    { fieldCode: "passport_number", value: "L898902C3", sourceSnippet: second },
    { fieldCode: "full_name", value: "Anna Maria Eriksson", sourceSnippet: first },
    { fieldCode: "issuing_country", value: "UTO", sourceSnippet: first },
    { fieldCode: "expiry_date", value: "2012-04-15", sourceSnippet: second },
  ];
  const defs = fields.map(({ fieldCode }) => ({ fieldCode, labelEn: fieldCode.replaceAll("_", " ") }));
  expect(passportMrzWitnesses(["cover", page], fields, defs)).toEqual({
    passport_number: { value: "L898902C3", page: 2, line: 2 },
    full_name: { value: "Anna Maria Eriksson", page: 2, line: 1 },
    issuing_country: { value: "UTO", page: 2, line: 1 },
  });
  for (const pages of [[first, second], [page, page], ["Passport number: OTHER", page], [page.slice(0, -1) + "9"]]) {
    expect(passportMrzWitnesses(pages, fields, defs)).not.toHaveProperty("passport_number");
  }
  expect(passportMrzWitnesses([page], [{ ...fields[0], sourceSnippet: fields[0].value }], defs)).toEqual({});
});

it("never accepts partial PDF coverage, empty rasters or aborted reads", async () => {
  const input = { method: "pdf-rendered-images", text: "", images: [{ fileName: "", base64: "", mimeType: "image/png" }],
    hasContent: true, pageCount: 2 };
  const control = new AbortController();
  expect(await readLabelledScan(input, labels, review, control.signal)).toBeUndefined();
  input.pageCount = 1;
  expect(await readLabelledScan(input, labels, review, control.signal)).toBeUndefined();
  control.abort();
  expect(await readLabelledScan(input, labels, review, control.signal)).toBeUndefined();
});
