import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { effectiveDmsMime } from "@/lib/dms/batch-admission";
import { extractFileContent } from "@/lib/dms/file-content-extractor";
import { readMachineSourcePages } from "../dms-machine-source";

const read = (bytes: Buffer, mime = "text/plain") =>
  extractFileContent(bytes, mime, "source", { requireCompletePdfText: true });
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const signal = new AbortController().signal;

describe("machine local document reader", () => {
  it("preserves the original MIME without accepting contradictory extensions", () => {
    expect(effectiveDmsMime("A.md", "text/plain")).toBe("text/plain");
    expect(effectiveDmsMime("A.MD", "text/markdown")).toBe("text/markdown");
    expect(effectiveDmsMime("A.txt", "text/markdown")).toBeNull();
    expect(effectiveDmsMime("A.pptx", "")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(effectiveDmsMime("A.pptx", "application/msword")).toBeNull();
    expect(effectiveDmsMime("A.ini", "text/plain")).toBeNull();
  });

  it("binds every original Arabic and English character and page with no normalization", async () => {
    const pages = ["  رقم الجواز: ٠٠١٢٣\r\nالاسم: اختبار\n", "Reference: A-0007\n"];
    const bytes = Buffer.from(pages.join("\f"));
    const content = await read(bytes, "text/markdown");
    expect(content).toMatchObject({ method: "plain-text", pageCount: 2, images: [], text: bytes.toString(),
      documentTextCoverage: { originalPages: 2, processedPages: 2, textSha256: hash(bytes), sourceSha256: hash(bytes) } });
    expect(await readMachineSourcePages(bytes, hash(bytes), content, signal)).toEqual(pages);
    const pin = content.documentTextCoverage!;
    for (const changed of [
      { text: content.text.trim() }, { pageCount: 1 }, { method: "docx-text" },
      { documentTextCoverage: { ...pin, textSha256: hash(Buffer.from("substitute")) } },
      { documentTextCoverage: { ...pin, processedPages: 1 } },
      { documentTextCoverage: undefined },
    ]) {
      expect(await readMachineSourcePages(bytes, hash(bytes), { ...content, ...changed }, signal)).toBeUndefined();
    }
    expect(await readMachineSourcePages(bytes, hash(bytes), content, AbortSignal.abort())).toBeUndefined();
  });

  it("reopens the original XLSX and rejects incomplete sheets and changed originals", async () => {
    const workbook = XLSX.utils.book_new();
    for (let i = 1; i <= 5; i++) {
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["الرقم", "000" + i]]), "Sheet" + i);
    }
    const bytes: Buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
    const content = await read(bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(content).toMatchObject({ method: "excel-text", pageCount: 5, images: [],
      documentTextCoverage: { originalPages: 5, processedPages: 5, sourceSha256: hash(bytes) } });
    const pages = await readMachineSourcePages(bytes, hash(bytes), content, signal);
    expect(pages).toEqual(content.text.split("\f"));
    expect(pages?.[4]).toContain("0005");
    const clipped = bytes.subarray(0, -1);
    expect(await readMachineSourcePages(clipped, hash(clipped), content, signal)).toBeUndefined();
    expect(await readMachineSourcePages(bytes, hash(bytes), { ...content, text: pages![0] }, signal)).toBeUndefined();
  });

  it("holds invalid encodings, binary signatures, overrides and overflows, without a partial read", async () => {
    const failures = [Buffer.from([0xff, 0xfe]), ...[
      "abc\0", "a\u202eb", "a\f\fb", "a\uFFFD", "  %PDF-1.6", "X".repeat(48_001),
      Array.from({ length: 17 }, () => "page").join("\f"),
    ].map(x => Buffer.from(x))];
    for (const bytes of failures) {
      expect(await read(bytes)).toEqual({ hasContent: false, images: [], text: "", method: "document-incomplete" });
    }
    expect((await read(Buffer.from("ع".repeat(48_000)))).text).toHaveLength(48_000);
    expect((await read(Buffer.from("A".repeat(200)), "application/msword")).hasContent).toBe(false);
  });
});
