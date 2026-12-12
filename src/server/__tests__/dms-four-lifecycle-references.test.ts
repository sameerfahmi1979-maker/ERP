import { describe, expect, it } from "vitest";
import { referenceSpellings } from "@/server/dms-four-lifecycle-references";

describe("referenceSpellings", () => {
  const eid = "784200000001234";

  it("covers exactly the 27 accepted separator combinations without changing digits", () => {
    const keys = referenceSpellings(eid, "784-2000 0001234", "EMIRATES_ID");
    expect(new Set(keys).size).toBe(27);
    expect(keys).toHaveLength(27);
    for (const key of keys) {
      expect(key).toMatch(/^784[ -]?2000[ -]?0000123[ -]?4$/u);
    }
  });

  it("retains a matching original with repeated whitespace and excludes a different ID", () => {
    const original = "784  2000-0000123 4";
    expect(referenceSpellings(eid, ` ${original} `, "EMIRATES_ID")).toContain(original);
    expect(referenceSpellings(eid, "784-2000-0000123-5", "EMIRATES_ID")).not.toContain("784-2000-0000123-5");
  });

  it("keeps passport punctuation, leading zeroes and observed case intact", () => {
    expect(referenceSpellings("AB-00/12.X_Y", " Ab-00/12.x_Y ", "PASSPORT_COPY"))
      .toEqual(["AB-00/12.X_Y", "ab-00/12.x_y", "Ab-00/12.x_Y"]);
    expect(referenceSpellings("AB-0012", "AB0012", "PASSPORT_COPY")).toEqual(["AB-0012", "ab-0012"]);
  });

  it("never expands a numeric passport as an Emirates ID", () => {
    expect(referenceSpellings(eid, null, "PASSPORT_COPY")).toEqual([eid]);
  });
});
