import "server-only";
import { tesseractPageEvidence } from "./tesseract-page-evidence";
import { azurePageEvidence, bindPng, paddlePageEvidence, requireEvidence, sha256, type OcrPageEvidence } from "./page-evidence";

/** Trusted, separately frozen replay manifest. Never construct from document content or an OCR response.
 * No credential, callback, URL or route to a production reader is accepted here. */
export interface OcrFixtureScope {
  purpose: "isolated-synthetic-comparison";
  destination: "offline";
  region: "local";
  retention: "memory-only";
  credentials: "none";
  engine: OcrPageEvidence["engine"];
  engineVersion: string;
  sourceSha256: string;
  totalPages: number;
  pages: readonly {
    pageNumber: number;
    side: OcrPageEvidence["side"];
    renderSha256: string;
    responseSha256: string;
    /** Independently recorded original-page orientation for unwarped Paddle reads. */
    orientation?: number;
  }[];
}

export interface OcrFixtureCapture {
  engine: OcrPageEvidence["engine"];
  engineVersion: string;
  source: Buffer;
  pages: readonly { png: Buffer; response: Buffer }[];
}

/** Replay one previously captured response per page. Reject all pages on any failure.
 * This yields reader observations only, never a production reader selection or approval. */
export function readOcrFixture(scope: OcrFixtureScope, capture: OcrFixtureCapture): OcrPageEvidence[] {
  requireEvidence(scope.purpose === "isolated-synthetic-comparison" && scope.destination === "offline" &&
    scope.region === "local" && scope.retention === "memory-only" && scope.credentials === "none" &&
    (scope.engine === "azure" || scope.engine === "paddleocr" || scope.engine === "tesseract") && scope.engine === capture.engine &&
    scope.engineVersion === capture.engineVersion && Number.isSafeInteger(scope.totalPages) &&
    scope.totalPages >= 1 && scope.totalPages <= 16 && scope.totalPages === capture.pages.length &&
    scope.totalPages === scope.pages.length && capture.source.length > 0 && capture.source.length <= 50 * 1024 * 1024 &&
    scope.sourceSha256 === sha256(capture.source));
  let total = 0;
  const pages: OcrPageEvidence[] = [];
  for (let index = 0; index < scope.totalPages; index++) {
    const pin = scope.pages[index], page = capture.pages[index];
    requireEvidence(pin && page && pin.pageNumber === index + 1 && page.response.length <= 4 * 1024 * 1024);
    total += page.png.length + page.response.length;
    requireEvidence(total <= 64 * 1024 * 1024 && sha256(page.response) === pin.responseSha256);
    const raster = bindPng(page.png, scope.sourceSha256, pin.pageNumber, pin.side);
    requireEvidence(raster.renderSha256 === pin.renderSha256);
    if (scope.engine === "tesseract") {
      requireEvidence(pin.orientation === undefined || pin.orientation === 0);
      pages.push(tesseractPageEvidence({
        png: page.png, sourceSha256: scope.sourceSha256, pageNumber: pin.pageNumber, side: pin.side,
        tsv: new TextDecoder("utf-8", { fatal: true }).decode(page.response), engineVersion: scope.engineVersion,
      }));
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(page.response));
    } catch {
      throw new Error("Invalid OCR capture.");
    }
    if (scope.engine === "azure") {
      pages.push(azurePageEvidence(raw, raster, scope.engineVersion));
    } else {
      requireEvidence(pin.orientation !== undefined);
      pages.push(paddlePageEvidence(raw, raster, scope.engineVersion, pin.orientation));
    }
  }
  return pages;
}
