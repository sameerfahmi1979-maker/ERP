import { expect, it } from "vitest";
import { documentMeaning, semanticHardText } from "../vocabulary";

it("keeps Arabic and Persian digits as hard semantic constraints with leading zeros", () => {
  const query = documentMeaning("جواز السفر ٠٠٧\u200f/٢٠٢٤", [{ id: 1, name_en: "Passport", type_code: "PASSPORT" }]);
  expect(query.typeIds).toEqual([1]);
  expect(semanticHardText(query.remainder)).toBe("٠٠٧/٢٠٢٤");
  expect(semanticHardText("صاحب التصريح P-۰۰۷.۲۳")).toBe("p-۰۰۷.۲۳");
  expect(semanticHardText("person DMS-00007 user@example.test")).toBe("dms-00007 user@example.test");
});
