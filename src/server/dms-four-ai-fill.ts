import "server-only";
import { z } from "zod";
import { getAuthContext } from "@/lib/rbac/check";
import { withMobileToken } from "@/lib/supabase/mobile-request";
import { createClient } from "@/lib/supabase/server";
import { retryAiIntake, startAiIntakeFromUploadSession } from "@/server/actions/dms/ai-intake";
import { hasDmsFourFillAuthority, withDmsFourFillAuthority } from "@/server/dms-four-ai-fill-authority";

const id = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ offset: true });
const inputSchema = z.strictObject({
  accessToken: z.string().min(1).max(8192),
  uploadSessionId: id,
  actorId: id,
  companyId: id,
  branchId: id.nullable(),
  sourceSha256: digest,
  operationId: z.uuid(),
  workerId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  controlVersion: z.int().nonnegative(),
  jobId: id,
  fence: id,
  retryFailed: z.boolean().optional(),
});

const receiptSchema = z.strictObject({
  state: z.literal("review_pending"),
  resultId: id,
  extractionRevision: digest,
  profileRevision: digest.nullable(),
});

const stateSchema = z.discriminatedUnion("state", [
  receiptSchema,
  z.strictObject({ state: z.literal("uploaded") }),
  z.strictObject({ state: z.literal("failed"), updatedAt: timestamp, canRetry: z.boolean() }),
  z.strictObject({ state: z.literal("processing") }),
  z.strictObject({
    state: z.literal("held"),
    reason: z.literal("native_provider_outcome_unconfirmed").optional(),
  }),
]);

export type DmsFourAiFillInput = z.infer<typeof inputSchema>;
type FillRead = z.infer<typeof stateSchema>;
export type DmsFourAiFillOutcome =
  | { status: "review_pending"; uploadSessionId: number; resultId: number; sourceSha256: string; extractionRevision: string; profileRevision: string }
  | { status: "processing"; reason: "native_processing" }
  | { status: "retryable"; reason: "native_intake_unconfirmed" | "native_fill_unavailable" }
  | { status: "held"; reason: "metered_reader_required" | "invalid_fill_claim" | "fill_actor_unavailable" | "native_intake_ineligible" | "native_fill_requires_reconciliation" | "native_profile_unpinned" | "native_provider_outcome_unconfirmed" };

function observedState(state: FillRead, input: DmsFourAiFillInput): DmsFourAiFillOutcome {
  switch (state.state) {
    case "review_pending":
      if (!state.profileRevision) return { status: "held", reason: "native_profile_unpinned" };
      return { status: "review_pending", uploadSessionId: input.uploadSessionId, resultId: state.resultId,
        sourceSha256: input.sourceSha256, extractionRevision: state.extractionRevision, profileRevision: state.profileRevision };
    case "processing": return { status: "processing", reason: "native_processing" };
    case "held": return { status: "held", reason: state.reason ?? "native_intake_ineligible" };
    case "failed": return state.canRetry ? { status: "retryable", reason: "native_fill_unavailable" }
      : { status: "held", reason: "native_fill_requires_reconciliation" };
    case "uploaded": return { status: "retryable", reason: "native_fill_unavailable" };
  }
}

/** Advances an existing verified intake through its ordinary scoped ERP actor. */
export async function runDmsFourAiFill(input: DmsFourAiFillInput, machine = false): Promise<DmsFourAiFillOutcome> {
  // The standalone build has no metered machine adapter. Never use the interactive provider as a fallback.
  if (machine) return { status: "held", reason: "metered_reader_required" };
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { status: "held", reason: "invalid_fill_claim" };

  try {
    return await withMobileToken(parsed.data.accessToken, async () => {
      const ctx = await getAuthContext();
      if (!hasDmsFourFillAuthority(parsed.data, ctx)) return { status: "held", reason: "fill_actor_unavailable" };
      const supabase = await createClient();

      const callNative = async (mode: string, native: Record<string, unknown> | null = null): Promise<unknown> => {
        try {
          const response = await supabase.rpc("dms_four_fill_native", {
            p_mode: mode,
            p_company: input.companyId,
            p_branch: input.branchId,
            p_worker: input.workerId,
            p_control_version: input.controlVersion,
            p_job: input.jobId,
            p_fence: input.fence,
            p_operation: input.operationId,
            p_intake: input.uploadSessionId,
            p_sha256: input.sourceSha256,
            p_native: native,
          }).retry(false);
          return response.error ? null : response.data;
        } catch {
          return null;
        }
      };

      const before = stateSchema.safeParse(await callNative("inspect"));
      if (!before.success) return { status: "retryable", reason: "native_intake_unconfirmed" };
      const retry = before.data.state === "failed" && before.data.canRetry && input.retryFailed === true;
      if (before.data.state !== "uploaded" && !retry) return observedState(before.data, input);

      await withDmsFourFillAuthority({
        uploadSessionId: input.uploadSessionId,
        actorId: input.actorId,
        companyId: input.companyId,
        branchId: input.branchId,
        sourceSha256: input.sourceSha256,
        operationId: input.operationId,
        fenceActive: async () => await callNative("check") === true,
        transition: async transition => {
          const revision = timestamp.safeParse(await callNative("transition", transition));
          return revision.success ? revision.data : null;
        },
        reserveDispatch: async (phase, claimAt, inputDigest) =>
          await callNative("dispatch", { phase, claimAt, inputDigest: inputDigest ?? null }) === true,
        readProfileRevision: async typeId => {
          const revision = digest.safeParse(await callNative("profile", { typeId }));
          return revision.success ? revision.data : null;
        },
        reset: request => callNative("reset", request),
        publish: async publication => receiptSchema.safeParse(await callNative("publish", publication)).success,
      }, () => before.data.state === "failed"
        ? retryAiIntake(input.uploadSessionId, before.data.updatedAt)
        : startAiIntakeFromUploadSession({ uploadSessionId: input.uploadSessionId }));

      // A returned action status alone cannot prove that the native result committed.
      const after = stateSchema.safeParse(await callNative("inspect"));
      return after.success ? observedState(after.data, input) : { status: "retryable", reason: "native_intake_unconfirmed" };
    });
  } catch {
    return { status: "retryable", reason: "native_intake_unconfirmed" };
  }
}
