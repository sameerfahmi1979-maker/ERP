import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";

/** Protected reader observations. Confidence never establishes source agreement. */
export interface OcrWordEvidence {
  text: string;
  /** x,y pairs, clockwise from the top left, in unchanged rendered page pixels. */
  polygon: number[];
  confidence: number;
  confidenceScope: "word" | "line";
}
export interface OcrLineEvidence {
  order: number;
  text: string;
  polygon: number[];
  words: OcrWordEvidence[];
  confidence: number;
  confidenceSource: "minimum-word" | "reader";
}
export interface OcrPageEvidence {
  sourceSha256: string;
  renderSha256: string;
  pageNumber: number;
  side: "front" | "back" | "unknown";
  width: number;
  height: number;
  engine: "azure" | "paddleocr" | "tesseract";
  engineVersion: string;
  regionLevel: "line" | "word";
  orientation: number;
  text: string;
  lines: OcrLineEvidence[];
}

export type RasterBinding = Pick<OcrPageEvidence, "sourceSha256" | "renderSha256" | "pageNumber" | "side" | "width" | "height">;
export const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function requireEvidence(valid: unknown): asserts valid {
  if (!valid) throw new Error("Incomplete or inconsistent OCR page evidence.");
}

/** Only unchanged, full-page PNG renders are comparable. Never guess a crop or inverse warp. */
export function bindPng(bytes: Buffer, sourceSha256: string, pageNumber: number, side: RasterBinding["side"]): RasterBinding {
  requireEvidence(bytes.length >= 33 && bytes.length <= 16 * 1024 * 1024 &&
    bytes.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452" &&
    /^[a-f0-9]{64}$/.test(sourceSha256) && Number.isSafeInteger(pageNumber) && pageNumber > 0 &&
    ["front", "back", "unknown"].includes(side));
  // The capture must describe one complete frame. A valid IHDR alone does not
  // rule out a truncated stream or unobserved animation frames.
  let at = 8, hasData = false, ended = false;
  while (at <= bytes.length - 12) {
    const length = bytes.readUInt32BE(at), kind = bytes.toString("latin1", at + 4, at + 8);
    requireEvidence(length <= bytes.length - at - 12 && (at === 8 || kind !== "IHDR") &&
      !["acTL", "fcTL", "fdAT"].includes(kind));
    at += 12 + length;
    if (kind === "IDAT" && length > 0) hasData = true;
    if (kind === "IEND") {
      ended = length === 0 && at === bytes.length;
      break;
    }
  }
  requireEvidence(ended && hasData);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  requireEvidence(width >= 50 && height >= 50 && width <= 10000 && height <= 10000 && width * height <= 25_000_000);
  return { sourceSha256, renderSha256: sha256(bytes), pageNumber, side, width, height };
}

const confidence = z.number().min(0).max(1);
const content = z.string().min(1).max(16384).refine(value => !!value.trim());
const polygon = z.array(z.number()).length(8);
const span = z.object({ offset: z.int().nonnegative(), length: z.int().positive() });

function region(points: number[], raster: RasterBinding) {
  requireEvidence(points.length === 8 && points.every((n, i) =>
    Number.isFinite(n) && n >= 0 && n <= (i % 2 ? raster.height : raster.width)));
  // Reject degenerate, self-intersecting and non-convex quadrilaterals.
  let direction = 0;
  for (let i = 0; i < 8; i += 2) {
    const j = (i + 2) % 8, k = (i + 4) % 8;
    const cross = (points[j] - points[i]) * (points[k+1] - points[i+1]) -
      (points[j+1] - points[i+1]) * (points[k] - points[i]);
    requireEvidence(cross !== 0 && (!direction || direction === Math.sign(cross)));
    direction = Math.sign(cross);
  }
  return points;
}

/** Spans establish sequence, but an unrelated region must never be attached to a line. */
function checkWordLocation(word: number[], line: number[]) {
  const x = (word[0] + word[2] + word[4] + word[6]) / 4;
  const y = (word[1] + word[3] + word[5] + word[7]) / 4;
  let direction = 0;
  for (let i = 0; i < 8; i += 2) {
    const j = (i + 2) % 8;
    const cross = (line[j] - line[i]) * (y - line[i+1]) - (line[j+1] - line[i+1]) * (x - line[i]);
    if (cross === 0) continue;
    requireEvidence(!direction || direction === Math.sign(cross));
    direction = Math.sign(cross);
  }
}

const azure = z.object({
  status: z.literal("succeeded"),
  analyzeResult: z.object({
    modelId: z.enum(["prebuilt-read", "prebuilt-layout"]),
    apiVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}(-preview)?$/),
    stringIndexType: z.literal("utf16CodeUnit"),
    content: z.string().min(1).max(100000),
    pages: z.array(z.object({
      pageNumber: z.literal(1), unit: z.literal("pixel"), width: z.int(), height: z.int(),
      angle: z.number().min(-180).max(180),
      lines: z.array(z.object({ content, polygon, spans: z.array(span).length(1) })).min(1).max(5000),
      words: z.array(z.object({ content, polygon, confidence, span })).min(1).max(20000),
    })).length(1),
  }),
});

/** One separate Read/Layout result per raster. Provider page 1 maps to the pinned original page. */
export function azurePageEvidence(raw: unknown, raster: RasterBinding, engineVersion: string): OcrPageEvidence {
  const result = azure.safeParse(raw);
  requireEvidence(result.success);
  const data = result.data.analyzeResult, page = data.pages[0];
  requireEvidence(engineVersion === data.modelId + "@" + data.apiVersion &&
    page.width === raster.width && page.height === raster.height);
  let next = 0, end = 0;
  const lines = page.lines.map((line, index): OcrLineEvidence => {
    const { offset, length } = line.spans[0];
    requireEvidence(offset >= end && !data.content.slice(end, offset).trim() &&
      length === line.content.length && data.content.slice(offset, offset + length) === line.content);
    end = offset + length;
    const words: OcrWordEvidence[] = [];
    let cursor = offset, minimum = 1;
    while (next < page.words.length && page.words[next].span.offset < end) {
      const word = page.words[next++], start = word.span.offset;
      requireEvidence(start >= cursor && !data.content.slice(cursor, start).trim() &&
        start + word.span.length <= end && word.span.length === word.content.length &&
        data.content.slice(start, start + word.span.length) === word.content);
      checkWordLocation(word.polygon, line.polygon);
      cursor = start + word.span.length;
      minimum = Math.min(minimum, word.confidence);
      words.push({ text: word.content, polygon: region(word.polygon, raster), confidence: word.confidence, confidenceScope: "word" });
    }
    requireEvidence(words.length && !data.content.slice(cursor, end).trim());
    return { order: index + 1, text: line.content, polygon: region(line.polygon, raster),
      words, confidence: minimum, confidenceSource: "minimum-word" };
  });
  requireEvidence(next === page.words.length && !data.content.slice(end).trim());
  return { ...raster, engine: "azure", regionLevel: "word", engineVersion, orientation: page.angle, lines, text: lines.map(l => l.text).join("\n") };
}

const quad = z.array(z.tuple([z.number(), z.number()])).length(4);
const paddle = z.object({
  page_index: z.null(),
  model_settings: z.object({ use_doc_preprocessor: z.literal(false) }),
  text_rec_score_thresh: z.literal(0),
  dt_polys: z.array(quad).min(1).max(5000),
  rec_polys: z.array(quad).min(1).max(5000),
  rec_scores: z.array(confidence).min(1).max(5000),
  rec_texts: z.array(content).min(1).max(5000),
  text_word: z.array(z.array(z.string().min(1))).max(5000).optional(),
  text_word_boxes: z.array(z.array(quad)).max(5000).optional(),
});

/** Offline PaddleX OCR export, return_word_box enabled. Preserve character boxes'
 * union per whitespace-delimited word. Paddle reports only line-level scores. */
export function paddlePageEvidence(raw: unknown, raster: RasterBinding, engineVersion: string, orientation: number): OcrPageEvidence {
  const result = paddle.safeParse(raw);
  requireEvidence(result.success && Number.isFinite(orientation) && Math.abs(orientation) <= 180 &&
    /^[a-zA-Z0-9._@+-]{1,128}$/.test(engineVersion));
  const d = result.data;
  const regionLevel = d.text_word === undefined && d.text_word_boxes === undefined ? "line" : "word";
  requireEvidence(regionLevel === "line" || (d.text_word?.length === d.rec_texts.length && d.text_word_boxes?.length === d.rec_texts.length));
  requireEvidence([d.dt_polys, d.rec_polys, d.rec_scores]
    .every(a => a.length === d.rec_texts.length));
  const lines = d.rec_texts.map((text, i): OcrLineEvidence => {
    const score = d.rec_scores[i], polygon = region(d.rec_polys[i].flat(), raster);
    const parts = d.text_word?.[i], boxes = d.text_word_boxes?.[i];
    if (!parts || !boxes) return { order: i + 1, text, polygon, confidence: score, confidenceSource: "reader", words: [] };
    requireEvidence(parts.length === boxes.length && parts.length <= 16384);
    let index = 0;
    const words = text.trim().split(/\s+/u).map((word): OcrWordEvidence => {
      let length = 0, left = raster.width, top = raster.height, right = 0, bottom = 0;
      while (length < word.length) {
        while (index < parts.length && !parts[index].trim()) index++;
        requireEvidence(index < parts.length && word.startsWith(parts[index], length));
        length += parts[index].length;
        const points = region(boxes[index++].flat(), raster);
        checkWordLocation(points, polygon);
        for (let j = 0; j < 8; j += 2) {
          left = Math.min(left, points[j]); right = Math.max(right, points[j]);
          top = Math.min(top, points[j+1]); bottom = Math.max(bottom, points[j+1]);
        }
      }
      return { text: word, polygon: [left,top,right,top,right,bottom,left,bottom],
        confidence: score, confidenceScope: "line" };
    });
    requireEvidence(parts.slice(index).every(p => !p.trim()));
    return { order: i + 1, text, polygon,
      words, confidence: score, confidenceSource: "reader" };
  });
  return { ...raster, engine: "paddleocr", regionLevel, engineVersion, orientation, lines, text: lines.map(l => l.text).join("\n") };
}
