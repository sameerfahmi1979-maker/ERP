import { z } from "zod";

const id = z.int().positive();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.string().max(160).refine(value => value.trim().length > 0 && !value.includes("\0"));
const instant = z.iso.datetime({ offset: true }).max(160);
const preparationPrompt = "dms-preparation/1";

// Preserve the exact policy for idempotent retries. The native operation checks
// expiry on first issue, after looking up a replay, and verifies scope and Quality.
const policy = z.strictObject({
  schemaVersion: z.literal("dms-service/1"),
  action: z.literal("compare_and_file"),
  subjectLinkMode: z.literal("deferred"),
  authorization: z.literal("qualified_cohort"),
  companyId: id,
  branchId: id,
  typeId: id,
  workerId: id,
  workerService: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  noticeOfficerId: id,
  expiresAt: instant,
  scopeBindingSha256: digest,
  sourceRootSha256: digest,
  layout: z.enum(["emirates-id/L3", "emirates-id/L3-scan", "emirates-id/L3-scan-unlinked"]),
  pipelineRevision: revision,
  profileRevision: digest,
  datasetId: id,
  datasetRevision: z.int32().positive(),
  datasetSha256: digest,
  evaluationId: id,
  rulesHash: digest,
  schemaHash: digest,
  rulesVersion: revision,
  preparationPromptVersion: z.literal(preparationPrompt),
  promptVersion: revision.refine(value => value.trim() !== preparationPrompt),
  reviewVersion: z.literal("dms-intake-review/3"),
  providerModel: revision,
  fillProviderId: id,
  reviewProviderId: id,
  fillProviderRevision: instant,
  reviewProviderRevision: instant,
}).refine(p => p.workerId !== p.noticeOfficerId, { path: ["noticeOfficerId"], message: "Use a separate notice recipient." });

export const recurringAuthorizationSchema = z.discriminatedUnion("intent", [
  z.strictObject({ intent: z.literal("issue"), operation: z.uuid(), policy }),
  z.strictObject({ intent: z.literal("revoke"), operation: z.uuid(), revision: id }),
]);

export type RecurringAuthorization = z.infer<typeof recurringAuthorizationSchema>;
