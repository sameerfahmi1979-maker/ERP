import JSZip from "jszip";
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { isMachineOfficeMethod, machineOfficeMethod, readMachineOfficePages } from "../machine-office";

const mime = "application/vnd.openxmlformats-officedocument.";
const ns = "http://schemas.openxmlformats.org/";
const word = ns + "wordprocessingml/2006/main";
const rel = ns + "officeDocument/2006/relationships";
const p = ns + "presentationml/2006/main";
const a = ns + "drawingml/2006/main";
const rels = (items: string) => '<Relationships xmlns="' + ns + 'package/2006/relationships">' + items + "</Relationships>";
const relation = (id: string, type: string, target: string) =>
  '<Relationship Id="' + id + '" Type="' + rel + "/" + type + '" Target="' + target + '"/>';
function office(path: string, kind: string) {
  return new JSZip()
    .file("_rels/.rels", rels(relation("root", "officeDocument", path)))
    .file("[Content_Types].xml", '<Types xmlns="' + ns + 'package/2006/content-types"><Override PartName="/' +
      path + '" ContentType="' + mime + kind + '.main+xml"/></Types>');
}
const bytes = (zip: JSZip) => zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
const text = (value: string) => "<w:t>" + value + "</w:t>";
const next = '<w:br w:type="page"/>';
const doc = (body: string) => office("word/document.xml", "wordprocessingml.document")
  .file("word/document.xml", '<w:document xmlns:w="' + word + '"><w:body><w:p><w:r>' +
    body + "</w:r></w:p></w:body></w:document>");
const readWord = async (zip: JSZip) => readMachineOfficePages(await bytes(zip), "docx-text");

describe("machine Office evidence", () => {
  it("binds exact package, method and MIME without a binary fallback", async () => {
    expect(machineOfficeMethod(mime + "wordprocessingml.document; charset=utf-8")).toBe("docx-text");
    expect(machineOfficeMethod(mime + "spreadsheetml.sheet")).toBe("excel-text");
    expect(machineOfficeMethod(mime + "presentationml.presentation")).toBe("pptx-text");
    expect(machineOfficeMethod("application/msword")).toBeUndefined();
    expect(isMachineOfficeMethod("toString")).toBe(false);
    const original = await bytes(doc(text("A")));
    expect(await readMachineOfficePages(original, "excel-text")).toBeUndefined();
    expect(await readMachineOfficePages(original, "docx-text", AbortSignal.abort())).toBeUndefined();
    expect(await readMachineOfficePages(original.subarray(0, -2), "docx-text")).toBeUndefined();
    expect(await readMachineOfficePages(Buffer.from("A"), "docx-text")).toBeUndefined();
  });

  it("preserves Word runs, escaped characters, source IDs, Arabic and page breaks", async () => {
    const officeDoc = doc(text("الاسم") + "<w:br/>" + text("اختبار &amp; رقم ٠٠١٢٣") + next +
      text("Ref-") + text("000123") + "<w:lastRenderedPageBreak/>" + text("Third"));
    expect(await readWord(officeDoc)).toEqual(["الاسم\nاختبار & رقم ٠٠١٢٣", "Ref-000123", "Third"]);
  });

  it("distinguishes a package thumbnail from body images", async () => {
    const original = doc(text("Training")).file("docProps/thumbnail.jpeg", "metadata only");
    expect(await readWord(original)).toEqual(["Training"]);
    original.file("word/_rels/document.xml.rels", rels(relation("picture", "image", "../docProps/thumbnail.jpeg")));
    expect(await readWord(original)).toBeUndefined();
  });

  it("never truncates, accepts a partial read, or treats hidden or image content as text", async () => {
    for (const zip of [
      doc(text("A") + next), doc(text("A") + "<w:drawing/>"), doc("<w:vanish/>" + text("A")),
      doc(text("A\u202e")), doc(text("A")).file("word/media/photo.png", "image"),
      doc(text("A")).file("word/header1.xml", "<w:hdr/>"),
      doc(text("A")).file("word/vbaProject.bin", "binary"),
      doc(text("A")).file("word/_rels/document.xml.rels", rels('<Relationship TargetMode="External"/>')),
      doc(text("A")).file("docProps/app.xml", '<Properties xmlns="' + ns + 'officeDocument/2006/extended-properties"><Pages>2</Pages></Properties>'),
      doc(text("A")).file("custom.xml", "<!DOCTYPE t><t/>"), doc(text("A")).file("../escape.xml", "<t/>"),
      doc(text("A")).file("unrelated.xml", " ".repeat(4_194_305)),
      doc(text("A".repeat(48_001))), doc(Array(17).fill(text("A")).join(next)),
    ]) expect(await readWord(zip)).toBeUndefined();
    expect(await readWord(doc(Array(16).fill(text("A")).join(next)))).toHaveLength(16);
    expect((await readWord(doc(text("A".repeat(48_000)))))?.[0]).toHaveLength(48_000);
  });

  it("rejects a changed payload even with unchanged ZIP size fields", async () => {
    const file = await doc(text("CONTROL")).generateAsync({ type: "nodebuffer" });
    const offset = file.indexOf("CONTROL");
    expect(offset).toBeGreaterThan(0);
    file[offset] ^= 1;
    expect(await readMachineOfficePages(file, "docx-text")).toBeUndefined();
  });

  it.each([false, true])("reads every workbook sheet in order with identifiers and shared strings %s", async bookSST => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["الاسم", "رقم"], ["تجربة", "000123"]]), "أول");
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Test", null, 200]]), "Second");
    const workbook = () => XLSX.write(book, { bookType: "xlsx", type: "buffer", bookSST });
    expect(await readMachineOfficePages(workbook(), "excel-text")).toEqual([
      "أول\nA1: الاسم\tB1: رقم\nA2: تجربة\tB2: 000123", "Second\nA1: Test\tC1: 200",
    ]);
    XLSX.utils.book_set_sheet_visibility(book, "Second", 1);
    expect(await readMachineOfficePages(workbook(), "excel-text")).toBeUndefined();
    XLSX.utils.book_set_sheet_visibility(book, "Second", 0);
    book.Sheets.Second.C1.f = "100+100";
    expect(await readMachineOfficePages(workbook(), "excel-text")).toBeUndefined();
  });

  it("retains explicit numeric display masks and holds ambiguous or hidden values", async () => {
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([[123, 45678]]);
    sheet.A1.z = "000000";
    sheet.B1.z = "yyyy-mm-dd";
    XLSX.utils.book_append_sheet(book, sheet, "Register");
    const read = () => readMachineOfficePages(XLSX.write(book, { bookType: "xlsx", type: "buffer" }), "excel-text");
    expect(await read()).toEqual(["Register\nA1: 000123\tB1: 2025-01-21"]);
    sheet.B1.z = ";;;";
    expect(await read()).toBeUndefined();
  });

  it("reads slides in presentation order and refuses hidden or missing slides", async () => {
    const slide = (value: string, show = 1) => '<p:sld xmlns:p="' + p + '" xmlns:a="' + a + '" show="' + show +
      '"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>' + value +
      "</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
    const zip = office("ppt/presentation.xml", "presentationml.presentation")
      .file("ppt/presentation.xml", '<p:presentation xmlns:p="' + p + '" xmlns:r="' + rel +
        '"><p:sldIdLst><p:sldId r:id="two"/><p:sldId r:id="one"/></p:sldIdLst></p:presentation>')
      .file("ppt/_rels/presentation.xml.rels", rels(relation("one", "slide", "slides/slide1.xml") +
        relation("two", "slide", "slides/slide2.xml")))
      .file("ppt/slides/slide1.xml", slide("Second"))
      .file("ppt/slides/slide2.xml", slide("الأول"));
    expect(await readMachineOfficePages(await bytes(zip), "pptx-text")).toEqual(["الأول", "Second"]);
    zip.file("ppt/slides/slide2.xml", slide("الأول", 0));
    expect(await readMachineOfficePages(await bytes(zip), "pptx-text")).toBeUndefined();
    zip.remove("ppt/slides/slide2.xml");
    expect(await readMachineOfficePages(await bytes(zip), "pptx-text")).toBeUndefined();
  });
});
