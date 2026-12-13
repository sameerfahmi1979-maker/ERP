import { expect, it } from "vitest";
import { printedDateValue } from "../printed-date";

it.each([
  ["٢٩ فبراير ٢٠٢٤", "2024-02-29"], ["۰۷ أغسطس ۲۰۲۷ م", "2027-08-07"],
  ["٧ اكتوبر ٢٠٢٥", "2025-10-07"], ["٣٠\u200f/٠٤\u200f/٢٠٢٦", "2026-04-30"],
  ["٢٢ May ٢٠٢٤", "2024-05-22"], ["٢٠٢٧-٠١-٠٢", "2027-01-02"],
  ["21st May 2026", "2026-05-21"], ["12/31/2026", "2026-12-31"],
])("recognizes the complete Gregorian date %s", (printed, iso) => {
  expect(printedDateValue(printed)).toBe(iso);
});

it.each(["٢٩ فبراير ٢٠٢٥", "٠٧/٠٨/٢٠٢٥", "13/05-2026", "١٤ رجب ١٤٤٨ هـ", "٢٠٢٦-١١-٠٣ هـ",
  "2026-10-10\n2028-11-11", "٢٠٢٦-\u202e١١-١١", "30 April 0000", "١١ مارس ٢٠٢٦ تقريبا"])(
  "does not infer an ambiguous, invalid, manipulated or non-Gregorian date from %s",
  printed => expect(printedDateValue(printed)).toBeNull(),
);
