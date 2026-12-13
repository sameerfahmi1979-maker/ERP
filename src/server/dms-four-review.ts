import "server-only";
import type { AuthContext } from "@/lib/rbac/check";
import type { z } from "zod";
import { exactReviewTargetSchema, runIndependentDmsReview } from "@/server/dms-intake-agent-review";

type ReviewTarget = z.infer<typeof exactReviewTargetSchema>;

type FourReviewOutcome = {
  status: "verified" | "held" | "superseded" | "unconfirmed" | "disabled" | "refused";
  reasons: readonly string[];
  reviewId?: number;
  sourceHash?: string;
  verifiedFields?: readonly string[];
};

export async function runDmsFourReview(
  ctx: AuthContext, target: ReviewTarget, signal: AbortSignal, machine = false,
): Promise<FourReviewOutcome> {
  if (machine) return { status: "disabled", reasons: ["metered_reader_required"] };
  const exact = exactReviewTargetSchema.safeParse(target);
  if (!exact.success) return { status: "refused", reasons: ["invalid_review_target"] };

  const result = await runIndependentDmsReview(ctx, exact.data, signal, exact.data);
  switch (result.status) {
    case "verified":
    case "held":
      return {
        status: result.status,
        reasons: result.reasons ?? [],
        reviewId: "reviewId" in result ? result.reviewId : undefined,
        sourceHash: "sourceHash" in result ? result.sourceHash : undefined,
        verifiedFields: "verifiedFields" in result ? result.verifiedFields : undefined,
      };
    case "superseded": return { status: "superseded", reasons: ["intake_or_analysis_changed"] };
    case "disabled": return { status: "disabled", reasons: ["independent_review_disabled"] };
    case "refused": return { status: "refused", reasons: ["independent_review_actor_or_scope_refused"] };
    case "idle": return { status: "unconfirmed", reasons: ["independent_review_busy"] };
    default: return { status: "unconfirmed", reasons: "reasons" in result
      ? result.reasons ?? ["independent_review_unconfirmed"] : ["independent_review_unconfirmed"] };
  }
}
