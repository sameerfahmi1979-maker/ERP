import { createHash } from "node:crypto";
import { isMachineOfficeMethod, machineOfficeMethod, readMachineOfficePages } from "./machine-office";

export type DocumentTextCoverage = {
  method: "docx-text" | "excel-text" | "pptx-text" | "plain-text";
  sourceSha256: string;
  originalPages: number;
  processedPages: number;
  textSha256: string;
};

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const textLimit = 48_000;

export function machineTextMethod(mime: string) {
  if (mime === "text/plain" || mime === "text/markdown") return "plain-text";
  return machineOfficeMethod(mime);
}

/** Preserve text, line endings and identifiers. Never invoke a Markdown renderer,
 * resolve an external reference or infer pagination from a character count. */
export async function readMachineText(bytes: Buffer, method: string, signal?: AbortSignal) {
  if (signal?.aborted || !bytes.length || bytes.length > 50 * 1024 * 1024) return;
  let pages: string[] | undefined;
  if (method === "plain-text") {
    if (bytes.length > textLimit * 3 + 3 || bytes.subarray(0, 1024).includes("%PDF-")) return;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return;
    }
    if (text.length > textLimit) return;
    pages = text.split("\f");
  } else if (isMachineOfficeMethod(method)) {
    pages = await readMachineOfficePages(bytes, method, signal);
  }
  if (signal?.aborted || !pages?.length || pages.length > 16 ||
      pages.some(page => !page.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(page))) return;
  const text = pages.join("\f");
  if (text.length > textLimit) return;
  const documentTextCoverage: DocumentTextCoverage = {
    method: method as DocumentTextCoverage["method"],
    sourceSha256: digest(bytes), originalPages: pages.length,
    processedPages: pages.length, textSha256: digest(text),
  };
  return { pages, text, documentTextCoverage };
}
