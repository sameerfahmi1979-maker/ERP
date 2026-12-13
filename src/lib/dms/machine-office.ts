import "server-only";
import { crc32, inflateRawSync } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { SSF } from "xlsx";
import { BATCH_MAX_BYTES } from "./batch-admission";

const mimePrefix = "application/vnd.openxmlformats-officedocument.";
const formats = {
  "docx-text": ["wordprocessingml.document", "word/document.xml"],
  "excel-text": ["spreadsheetml.sheet", "xl/workbook.xml"],
  "pptx-text": ["presentationml.presentation", "ppt/presentation.xml"],
} as const;
type Method = keyof typeof formats;
export function isMachineOfficeMethod(method: string): method is Method {
  return Object.hasOwn(formats, method);
}
export function machineOfficeMethod(mimeType: string): Method | undefined {
  const mime = mimeType.split(";")[0].trim().toLowerCase();
  return (Object.keys(formats) as Method[]).find(key => mimePrefix + formats[key][0] === mime);
}

// These are logical evidence units. Word supplies explicit or last-rendered page
// breaks. Each workbook sheet or presentation slide occupies its own unit.
const maxPages = 16, maxChars = 48_000;
const packageNs = "http://schemas.openxmlformats.org/package/2006/";
const officeNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const sheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const ppt = "http://schemas.openxmlformats.org/presentationml/2006/main";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
const unsafe = /[\u0000\f\uFFFD\u202a-\u202e\u2066-\u2069]/u;
function requireEvidence(test: unknown): asserts test {
  if (!test) throw new Error("Incomplete Office evidence");
}

// Inspect the directory before decompression. Do not rely on declared lengths
// alone or extract to disk. Only standard, single-volume text packages qualify.
function unpack(bytes: Buffer) {
  const end = bytes.length - 22;
  requireEvidence(end > 0 && bytes.length <= BATCH_MAX_BYTES && bytes.readUInt32LE(end) === 0x06054b50 &&
    !bytes.readUInt16LE(end + 20) && !bytes.readUInt32LE(end + 4));
  const count = bytes.readUInt16LE(end + 10), directory = bytes.readUInt32LE(end + 16);
  requireEvidence(count > 0 && count <= 512 && count === bytes.readUInt16LE(end + 8) &&
    directory + bytes.readUInt32LE(end + 12) === end);
  const parts = new Map<string, string>(), seen = new Set<string>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let offset = directory, total = 0;
  for (let i = 0; i < count; i++) {
    requireEvidence(offset + 46 <= end && bytes.readUInt32LE(offset) === 0x02014b50);
    const local = bytes.readUInt32LE(offset + 42), flags = bytes.readUInt16LE(offset + 8);
    const codec = bytes.readUInt16LE(offset + 10), checksum = bytes.readUInt32LE(offset + 16);
    const length = bytes.readUInt32LE(offset + 20), size = bytes.readUInt32LE(offset + 24);
    const n = bytes.readUInt16LE(offset + 28);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + n));
    total += size;
    requireEvidence(n > 0 && n <= 256 && !seen.has(name.toLowerCase()) &&
      /^[a-zA-Z0-9_()[\]./-]+$/.test(name) && !/(^\/|\/\/|(?:^|\/)\.{1,2}(?:$|\/))/.test(name) &&
      !bytes.readUInt16LE(offset + 34) && !(flags & ~0x80e) && (codec === 0 || codec === 8) &&
      size <= 4_194_304 && total <= 12_582_912 && local + 30 <= directory &&
      bytes.readUInt32LE(local) === 0x04034b50 && bytes.readUInt16LE(local + 6) === flags &&
      bytes.readUInt16LE(local + 8) === codec && bytes.readUInt16LE(local + 26) === n &&
      bytes.subarray(local + 30, local + 30 + n).equals(bytes.subarray(offset + 46, offset + 46 + n)));
    seen.add(name.toLowerCase());
    const start = local + 30 + n + bytes.readUInt16LE(local + 28);
    requireEvidence(start + length <= directory);
    const descriptor = start + length;
    const fields = flags & 8 ? descriptor + (bytes.readUInt32LE(descriptor) === 0x08074b50 ? 4 : 0) : local + 14;
    requireEvidence(fields + 12 <= directory && bytes.readUInt32LE(fields) === checksum &&
      bytes.readUInt32LE(fields + 4) === length && bytes.readUInt32LE(fields + 8) === size);
    offset += 46 + n + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (name.endsWith("/")) {
      requireEvidence(size === 0 && length === 0);
      continue;
    }
    // The package preview is metadata, never input to a document reader.
    const preview = /^docProps\/thumbnail\.(?:jpe?g|png|wmf|emf)$/.test(name);
    requireEvidence((preview || /\.(xml|rels)$/.test(name)) &&
      !/(?:^|\/)(?:media|embeddings|activeX|externalLinks|drawings|charts|notesSlides|diagrams|header\d*\.xml|footer\d*\.xml|comments\d*\.xml|footnotes\.xml|endnotes\.xml)(?:\/|$)/i.test(name));
    const data = bytes.subarray(start, start + length);
    const xml = codec === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(size, 1) }) : data;
    requireEvidence(xml.length === size && crc32(xml) === checksum);
    if (!preview) parts.set(name, decoder.decode(xml));
  }
  requireEvidence(offset === end);
  return parts;
}

type Element = { ns: string; name: string; attrs: Map<string, string>; children: Element[]; text: string };
const attr = (el: Element, key: string, ns = "") => el.attrs.get(ns + "#" + key);
const children = (el: Element, ns: string, name: string) => el.children.filter(c => c.ns === ns && c.name === name);
function one(el: Element, ns: string, name: string) {
  const matches = children(el, ns, name);
  requireEvidence(matches.length === 1);
  return matches[0];
}
function visit(el: Element, action: (e: Element) => void) {
  action(el);
  for (const item of el.children) visit(item, action);
}

function parseParts(parts: Map<string, string>) {
  const roots = new Map<string, Element>();
  let nodes = 0;
  for (const [path, xml] of parts) {
    const parser = new SaxesParser({ xmlns: true });
    const stack: Element[] = [];
    parser.on("doctype", () => requireEvidence(false));
    parser.on("processinginstruction", () => requireEvidence(false));
    parser.on("xmldecl", decl => requireEvidence(!decl.encoding || /^utf-8$/i.test(decl.encoding)));
    parser.on("opentag", (tag: SaxesTagNS) => {
      requireEvidence(++nodes <= 100_000 && stack.length < 64 && Object.keys(tag.attributes).length <= 256 &&
        !/^(?:AlternateContent|altChunk|drawing|object|pict|OLEObject|vanish|webHidden|del|moveFrom|moveTo|ins|fldSimple|fldChar|instrText|sym|hyperlink|externalReference|headerFooter)$/.test(tag.local));
      if (tag.local === "Relationship") {
        requireEvidence((tag.attributes.TargetMode?.value ?? "Internal") === "Internal" &&
          !/\/(?:image|oleObject|package|audio|video|externalLink)$/.test(tag.attributes.Type?.value ?? ""));
      }
      if (tag.local === "t" && (tag.uri === word || tag.uri === drawing)) {
        const parent = stack[stack.length - 1], paragraph = stack[stack.length - 2];
        requireEvidence(parent?.ns === tag.uri && parent.name === "r" &&
          paragraph?.ns === tag.uri && paragraph.name === "p");
      }
      const attrs = new Map<string, string>();
      for (const a of Object.values(tag.attributes)) attrs.set(a.uri + "#" + a.local, a.value);
      const el: Element = { ns: tag.uri, name: tag.local, children: [], text: "", attrs };
      if (stack.length) stack[stack.length - 1].children.push(el);
      else roots.set(path, el);
      stack.push(el);
    });
    const text = (value: string) => {
      if (stack.length) stack[stack.length - 1].text += value;
    };
    parser.on("text", text);
    parser.on("cdata", text);
    parser.on("closetag", () => { stack.pop(); });
    parser.write(xml).close();
  }
  return (path: string, ns: string, name: string) => {
    const root = roots.get(path);
    requireEvidence(root?.ns === ns && root.name === name);
    return root;
  };
}
type Root = ReturnType<typeof parseParts>;

function relationships(root: Root, path: string) {
  const ns = packageNs + "relationships";
  const refs = new Map<string, {target: string; type: string}>();
  for (const rel of root(path, ns, "Relationships").children) {
    const id = attr(rel, "Id"), type = attr(rel, "Type"), target = attr(rel, "Target");
    requireEvidence(rel.ns === ns && rel.name === "Relationship" && id && type && target &&
      !refs.has(id) && (attr(rel, "TargetMode") ?? "Internal") === "Internal" &&
      !/[:\\%?#]/.test(target));
    refs.set(id, { target, type });
  }
  return refs;
}

function wordPages(root: Root, parts: Map<string, string>) {
  const body = one(root("word/document.xml", word, "document"), word, "body");
  const pages = [""];
  visit(body, el => {
    requireEvidence(el.ns === word && (el.name === "t" || !el.text.trim()));
    const br = el.name === "br" ? attr(el, "type", word) ?? "textWrapping" : "";
    if (br === "page" || el.name === "lastRenderedPageBreak" || el.name === "pageBreakBefore") {
      requireEvidence(pages.length < maxPages);
      pages.push("");
    } else if (el.name === "t") {
      requireEvidence(!el.children.length);
      pages[pages.length - 1] += el.text;
    } else if (el.name === "tab") pages[pages.length - 1] += "\t";
    else if (el.name === "p" || el.name === "cr" || br === "textWrapping") pages[pages.length - 1] += "\n";
    else requireEvidence(!br && !["softHyphen", "noBreakHyphen", "numPr", "contentPart"].includes(el.name));
  });
  if (parts.has("docProps/app.xml")) {
    const ns = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties";
    const counts = children(root("docProps/app.xml", ns, "Properties"), ns, "Pages");
    if (counts.length) requireEvidence(counts.length === 1 && Number(counts[0].text) === pages.length);
  }
  return pages;
}

function stringValue(el: Element) {
  let text = "";
  visit(el, item => {
    requireEvidence(item.name !== "rPh" && !/_[xX][\dA-Fa-f]{4}_/.test(item.text));
    if (item.ns === sheet && item.name === "t") text += item.text;
    else requireEvidence(!item.text.trim());
  });
  return text;
}

function workbookPages(root: Root, parts: Map<string, string>) {
  const book = root("xl/workbook.xml", sheet, "workbook");
  const entries = children(one(book, sheet, "sheets"), sheet, "sheet");
  const refs = relationships(root, "xl/_rels/workbook.xml.rels");
  const strings = parts.has("xl/sharedStrings.xml")
    ? children(root("xl/sharedStrings.xml", sheet, "sst"), sheet, "si").map(stringValue) : [];
  const styleSheet = parts.has("xl/styles.xml") ? root("xl/styles.xml", sheet, "styleSheet") : undefined;
  const styles = styleSheet ? children(one(styleSheet, sheet, "cellXfs"), sheet, "xf") : [];
  const formats = new Map<string, string>();
  if (styleSheet) for (const group of children(styleSheet, sheet, "numFmts")) {
    for (const format of children(group, sheet, "numFmt")) {
      const key = attr(format, "numFmtId"), code = attr(format, "formatCode");
      requireEvidence(key && code && !formats.has(key));
      formats.set(key, code);
    }
  }
  const date1904 = children(book, sheet, "workbookPr").some(el => ["1", "true"].includes(attr(el, "date1904") ?? ""));
  const seen = new Set<string>();
  requireEvidence(entries.length <= maxPages && entries.length === [...parts.keys()].filter(p => /^xl\/worksheets\/[^/]+\.xml$/.test(p)).length);
  return entries.map(entry => {
    const ref = refs.get(attr(entry, "id", officeNs) ?? "");
    const name = attr(entry, "name");
    requireEvidence(name && !/[\r\n\t]/.test(name) && (attr(entry, "state") ?? "visible") === "visible" &&
      ref?.type === officeNs + "/worksheet");
    const path = ref.target.startsWith("/") ? ref.target.slice(1) : "xl/" + ref.target;
    requireEvidence(/^xl\/worksheets\/sheet\d+\.xml$/.test(path) && !seen.has(path));
    seen.add(path);
    const worksheet = root(path, sheet, "worksheet");
    visit(worksheet, el => {
      requireEvidence(!["f", "formula", "conditionalFormatting", "autoFilter", "oleObjects"].includes(el.name) &&
        !["1", "true"].includes(attr(el, "hidden") ?? "") && attr(el, "ht") !== "0" && attr(el, "width") !== "0");
    });
    const cells = new Set<string>();
    let page = name;
    for (const row of children(one(worksheet, sheet, "sheetData"), sheet, "row")) {
      const values: string[] = [];
      let rowLength = 0;
      for (const cell of children(row, sheet, "c")) {
        const address = attr(cell, "r"), type = attr(cell, "t") ?? "n";
        requireEvidence(address && /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(address) &&
          address.replace(/^[A-Z]+/, "") === attr(row, "r") && !cells.has(address));
        cells.add(address);
        if (!cell.children.length) continue;
        requireEvidence(cell.children.length === 1);
        let value = type === "inlineStr" ? stringValue(one(cell, sheet, "is")) : one(cell, sheet, "v").text;
        const style = attr(cell, "s") ?? "0";
        requireEvidence(/^\d+$/.test(style) && ((!styles.length && style === "0") || styles[+style]));
        const formatId = styles[+style] ? attr(styles[+style], "numFmtId") ?? "0" : "0";
        if (!["0", "49"].includes(formatId)) {
          // Use only unambiguous explicit masks. Never guess regional date formats
          // or expose a date serial or a de-padded document number as evidence.
          const mask = formats.get(formatId);
          requireEvidence(type === "n" && mask && /^\d{1,15}$/.test(value) &&
            /^(?:0{1,20}|yyyy-mm-dd|dd[-/.]mm[-/.]yyyy|mm[-/.]dd[-/.]yyyy)$/i.test(mask));
          if (!mask.startsWith("0")) requireEvidence(+value > 0 && (date1904 || +value !== 60) && +value <= 2958465);
          value = SSF.format(mask, +value, { date1904 });
          requireEvidence(value && /^[\d./-]+$/.test(value));
        }
        if (type === "s") {
          requireEvidence(/^\d+$/.test(value) && +value < strings.length);
          value = strings[+value];
        } else if (type === "n") {
          if (["0", "49"].includes(formatId)) requireEvidence(/^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/.test(value));
        }
        else requireEvidence(type === "inlineStr" || type === "str");
        requireEvidence(!/_[xX][\dA-Fa-f]{4}_/.test(value) && value.length <= maxChars);
        rowLength += value.length + address.length + 3;
        requireEvidence(rowLength <= maxChars);
        if (value.trim()) values.push(address + ": " + value);
      }
      if (values.length) page += "\n" + values.join("\t");
      requireEvidence(page.length <= maxChars);
    }
    requireEvidence(page.length > name.length);
    return page;
  });
}

function slidePages(root: Root, parts: Map<string, string>) {
  const deck = root("ppt/presentation.xml", ppt, "presentation");
  const entries = children(one(deck, ppt, "sldIdLst"), ppt, "sldId");
  const refs = relationships(root, "ppt/_rels/presentation.xml.rels");
  const seen = new Set<string>();
  requireEvidence(entries.length <= maxPages && entries.length === [...parts.keys()].filter(p => /^ppt\/slides\/[^/]+\.xml$/.test(p)).length);
  return entries.map(entry => {
    const ref = refs.get(attr(entry, "id", officeNs) ?? "");
    requireEvidence(ref?.type === officeNs + "/slide");
    const path = ref.target.startsWith("/") ? ref.target.slice(1) : "ppt/" + ref.target;
    requireEvidence(/^ppt\/slides\/slide\d+\.xml$/.test(path) && !seen.has(path));
    seen.add(path);
    const slide = root(path, ppt, "sld");
    requireEvidence(["1", "true"].includes(attr(slide, "show") ?? "1"));
    let text = "";
    visit(one(one(slide, ppt, "cSld"), ppt, "spTree"), el => {
      requireEvidence(!["1", "true"].includes(attr(el, "hidden") ?? "") &&
        !["fld", "graphicFrame", "pic", "oleObj"].includes(el.name));
      if (el.ns === drawing && el.name === "t") text += el.text;
      else if (el.ns === drawing && ["p", "br"].includes(el.name)) text += "\n";
      else requireEvidence(!el.text.trim());
    });
    return text;
  });
}

/** Re-read the original on each verification. Never accept a legacy binary,
 * hidden sheet, cached formula, incomplete page, or best-effort preview. */
export async function readMachineOfficePages(
  bytes: Buffer, method: string, signal?: AbortSignal,
): Promise<string[] | undefined> {
  if (signal?.aborted || !isMachineOfficeMethod(method)) return;
  try {
    const [mime, path] = formats[method];
    const parts = unpack(bytes);
    const root = parseParts(parts);
    const types = packageNs + "content-types";
    const overrides = children(root("[Content_Types].xml", types, "Types"), types, "Override");
    const main = overrides.filter(el => attr(el, "PartName") === "/" + path);
    requireEvidence(main.length === 1 && attr(main[0], "ContentType") === mimePrefix + mime + ".main+xml" &&
      !overrides.some(el => /macroEnabled|vbaProject/i.test(attr(el, "ContentType") ?? "")));
    const docs = [...relationships(root, "_rels/.rels").values()].filter(r => r.type === officeNs + "/officeDocument");
    requireEvidence(docs.length === 1 && [path, "/" + path].includes(docs[0].target));
    const pages = (method === "docx-text" ? wordPages(root, parts)
      : method === "excel-text" ? workbookPages(root, parts) : slidePages(root, parts)).map(page => page.trim());
    if (!signal?.aborted && pages.length && pages.length <= maxPages && pages.join("\f").length <= maxChars &&
        pages.every(page => !!page && !unsafe.test(page))) return pages;
  } catch {
    // Hold the original without logging XML, internal filenames or parser exceptions.
    return;
  }
}
