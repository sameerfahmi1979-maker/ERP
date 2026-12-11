import "server-only";
import {createHash, createHmac} from "node:crypto";
import {z} from "zod";
import {getAdminConfig} from "@/lib/config/server-features";
import type {ReportRunResult} from "@/lib/report-center/types";
import type {EmailAttachment} from "./email-types";

const address = z.string().email().max(254);
const attachment = z.strictObject({
  filename: z.string().min(1).max(255).regex(/^[^/\\\r\n\0]+$/),
  contentType: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/),
  base64Content: z.string().min(1).max(4_000_000),
  sizeBytes: z.number().int().positive().max(3_000_000),
}).refine(a => {
  const bytes = Buffer.from(a.base64Content, "base64");
  return bytes.length === a.sizeBytes && bytes.toString("base64") === a.base64Content;
});

export const releaseMessage = z.strictObject({
  to: z.array(address).min(1).max(100),
  cc: z.array(address).max(100).default([]),
  bcc: z.array(address).max(100).default([]),
  subject: z.string().min(1).max(500).regex(/^[^\r\n\0]+$/),
  body: z.string().max(10000),
  attachment,
  runId: z.number().int().positive().safe(),
  artifactProof: z.string().regex(/^[0-9a-f]{64}$/),
}).refine(m => m.to.length + m.cc.length + m.bcc.length <= 100);
export type ReleaseMessage = z.infer<typeof releaseMessage>;

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function fileIdentity(a: EmailAttachment) {
  return [a.filename, a.contentType, a.sizeBytes, hash(Buffer.from(a.base64Content, "base64"))];
}

// The same signed artifact must still be producible from current visible data.
// Re-rendering a PDF or spreadsheet can change timestamps and internal file IDs.
export function reportArtifactProof(actorId: number, runId: number, code: string, result: ReportRunResult, a: EmailAttachment) {
  if (!result.success || !result.data || !result.analyticalBrandingVersion) throw Error("Report unavailable");
  return createHmac("sha256", getAdminConfig().serviceKey).update(JSON.stringify([
    "report-artifact-v1", actorId, runId, code, result.analyticalBrandingVersion,
    result.data.columns, result.data.rows.map(row => result.data!.columns.map(c => row[c])), fileIdentity(a),
  ])).digest("hex");
}

export function releaseDigest(input: ReleaseMessage) {
  return hash(JSON.stringify(["report-release-v1", input.runId, input.artifactProof, input.to,
    input.cc, input.bcc, input.subject, input.body, fileIdentity(input.attachment)]));
}
