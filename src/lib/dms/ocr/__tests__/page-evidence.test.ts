import { afterEach, beforeAll, expect, it, vi } from "vitest";
import sharp from "sharp";
import { AzureDocumentIntelligenceAdapter } from "../../ai/azure-document-intelligence-adapter";
import { AzureOcrProvider } from "../azure-ocr-provider";
import { readOcrFixture, type OcrFixtureScope, type OcrFixtureCapture } from "../fixture-reader";
import { bindPng, sha256 } from "../page-evidence";

vi.mock("@/lib/settings/resolve-ai-secret", () => ({ resolveAiProviderSecret: () => "offline-key" }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const source = Buffer.from("synthetic bilingual pages");
let png: Buffer;
beforeAll(async () => {
  png = await sharp({ create: { width: 100, height: 60, channels: 3, background: "white" } }).png().toBuffer();
});

const quad = [[1,1],[99,1],[99,30],[1,30]];
const arabic = [[50,1],[99,1],[99,30],[50,30]];
const latin = [[1,1],[49,1],[49,30],[1,30]];
const azure = () => ({
  status: "succeeded",
  analyzeResult: {
    modelId: "prebuilt-read", apiVersion: "2024-11-30", stringIndexType: "utf16CodeUnit",
    content: "نص Test",
    pages: [{ pageNumber: 1, angle: -90, unit: "pixel", width: 100, height: 60,
      lines: [{ content: "نص Test", polygon: quad.flat(), spans: [{ offset: 0, length: 7 }] }],
      words: [
        { content: "نص", polygon: arabic.flat(), confidence: 0.99, span: { offset: 0, length: 2 } },
        { content: "Test", polygon: latin.flat(), confidence: 0.75, span: { offset: 3, length: 4 } },
      ],
    }],
  },
});
const paddle = {
  page_index: null, model_settings: { use_doc_preprocessor: false }, text_rec_score_thresh: 0,
  dt_polys: [quad], rec_polys: [quad], rec_scores: [0.91], rec_texts: ["نص Test"],
};

function fixture(raw: unknown, engine: "azure" | "paddleocr" = "azure") {
  const response = Buffer.from(JSON.stringify(raw));
  const engineVersion = engine === "azure" ? "prebuilt-read@2024-11-30" : "PP-OCRv5-mobile";
  const scope: OcrFixtureScope = {
    purpose: "isolated-synthetic-comparison", destination: "offline", region: "local", credentials: "none",
    retention: "memory-only", engine, engineVersion, sourceSha256: sha256(source), totalPages: 2,
    pages: [1,2].map(pageNumber => ({
      pageNumber, renderSha256: sha256(png), responseSha256: sha256(response),
      side: pageNumber === 1 ? "front" : "back", orientation: 0,
    })),
  };
  const capture: OcrFixtureCapture = { engine, engineVersion, source, pages: [{ png, response }, { png, response }] };
  return { scope, capture };
}

it("binds each separate Azure read to the original file, page, side and RTL word coordinates", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { scope, capture } = fixture(azure());
  const pages = readOcrFixture(scope, capture);
  expect(pages[1]).toMatchObject({
    engineVersion: scope.engineVersion, sourceSha256: sha256(source), renderSha256: sha256(png),
    pageNumber: 2, side: "back", orientation: -90, regionLevel: "word", text: "نص Test",
    lines: [{ order: 1, confidence: 0.75, confidenceSource: "minimum-word",
      words: [{ text: "نص", polygon: arabic.flat(), confidence: 0.99 }, { text: "Test", confidence: 0.75 }] }],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["purpose", "region", "destination", "credentials", "retention", "engine", "engineVersion", "sourceSha256"])(
  "rejects a mismatch in %s before scoring", key => {
    const { scope, capture } = fixture(azure());
    expect(() => readOcrFixture({ ...scope, [key]: "unapproved" }, capture)).toThrow();
  });

it("rejects incomplete pages and substituted source, render or response bytes", () => {
  const { scope, capture } = fixture(azure());
  const page = capture.pages[0], altered = Buffer.from("altered");
  for (const patch of [
    { source: altered }, { pages: [page] }, { pages: [page, { ...page, png: altered }] },
    { pages: [page, { ...page, response: altered }] },
  ]) expect(() => readOcrFixture(scope, { ...capture, ...patch })).toThrow();
  expect(() => readOcrFixture({ ...scope, pages: scope.pages.slice().reverse() }, capture)).toThrow();
});

it("rejects a truncated or animated raster even with a matching digest", () => {
  const animation = Buffer.from(png);
  animation.write("acTL", 37, "latin1");
  for (const bytes of [png.subarray(0, png.length - 12), animation]) {
    expect(() => bindPng(bytes, sha256(bytes), 1, "unknown")).toThrow();
  }
});

it.each(["missing", "extra", "wrong word", "wrong geometry", "other row", "degenerate", "low precision", "hidden", "cropped"])(
  "holds inconsistent Azure evidence (%s)", issue => {
    const raw = azure(), page = raw.analyzeResult.pages[0];
    if (issue === "missing") page.words.pop();
    if (issue === "extra") raw.analyzeResult.pages.push(page);
    if (issue === "wrong word") page.words[1].content = "Text";
    if (issue === "wrong geometry") page.words[0].polygon[0] = -5;
    if (issue === "other row") page.words[0].polygon = [1,35,40,35,40,55,1,55];
    if (issue === "degenerate") page.lines[0].polygon.fill(0);
    if (issue === "low precision") page.words[1].confidence = 1.2;
    if (issue === "hidden") raw.analyzeResult.content += " hidden";
    if (issue === "cropped") page.width = 99;
    const { scope, capture } = fixture(raw);
    expect(() => readOcrFixture(scope, capture)).toThrow("Incomplete or inconsistent OCR page evidence.");
  });

it("preserves Paddle line-only limitations and never invents a word score", () => {
  const lines = fixture(paddle, "paddleocr");
  expect(readOcrFixture(lines.scope, lines.capture)[0]).toMatchObject({
    regionLevel: "line", lines: [{ words: [], confidence: 0.91 }],
  });
  const words = fixture({ ...paddle, text_word: [["نص", "Test"]], text_word_boxes: [[arabic, latin]] }, "paddleocr");
  expect(readOcrFixture(words.scope, words.capture)[0].lines[0].words[0])
    .toMatchObject({ text: "نص", confidenceScope: "line", polygon: arabic.flat() });
});

it("rejects untracked Paddle transforms, dropped detections and partial word boxes", () => {
  for (const patch of [{ model_settings: { use_doc_preprocessor: true } }, { dt_polys: [quad,quad] }, { text_word: [["نص"]] }]) {
    const { scope, capture } = fixture({ ...paddle, ...patch }, "paddleocr");
    expect(() => readOcrFixture(scope, capture)).toThrow();
  }
});

it("propagates validated regions through the Azure adapter and provider using a mock transport", async () => {
  vi.useFakeTimers();
  const root = "https://offline.cognitiveservices.azure.com";
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202, headers: {
    "Operation-Location": root + "/documentintelligence/documentModels/prebuilt-read/analyzeResults/offline",
  } })).mockResolvedValueOnce(Response.json(azure()));
  vi.stubGlobal("fetch", fetch);
  const adapter = new AzureDocumentIntelligenceAdapter({
    id: 1, providerName: "offline", providerType: "azure_document_intelligence", configCode: "OFFLINE",
    purpose: "dms", isEnabled: true, isActive: true, isDefault: false, requiresHumanReview: true,
    confidenceThreshold: 0, secretRef: "OFFLINE", modelId: "prebuilt-read", apiEndpoint: root,
  });
  const pending = new AzureOcrProvider(adapter).extractText({ buffer: png, fileName: "synthetic.png", mimeType: "image/png" });
  await vi.advanceTimersByTimeAsync(1001);
  const result = await pending;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][0]).toContain("stringIndexType=utf16CodeUnit");
  expect(result.pageEvidence?.[0].sourceSha256).toEqual(sha256(png));
  expect(result.pages).toEqual([{ pageNumber: 1, text: "نص Test" }]);
});
