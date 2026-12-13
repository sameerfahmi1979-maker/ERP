import "server-only";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  aiApprovalInputSchema, aiApprovalPreparationSchema, aiApprovalReceiptSchema, type AiApprovalResult,
} from "@/lib/dms/numbered-ai-approval";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyAndAttestIntakeSource } from "@/server/dms-intake-source-attestation";
import { approveDmsFourNumberedIntake } from "@/server/numbered-ai-approval";

const id = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scopeSchema = z.object({
  companyId: id, branchId: id, serviceId: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  controlVersion: z.int().nonnegative(), runId: z.uuid(), leaseToken: z.uuid(),
});
const claimSchema = z.object({
  operationId: z.uuid(), fence: id, intakeId: id, resultId: id, sourceHash: digest,
  receiptOnly: z.boolean().optional(),
  typeId: id, profileRevision: digest, release: z.looseObject({ subjectLinkMode: z.literal("deferred") }),
});
// The native service chooses the case. A current review must have its own
// qualified policy and object-bound evidence. Never relabel a retained review.
const revision = z.string().trim().min(1);
const eidRelease = claimSchema.shape.release.extend({
  variant: z.enum(["emirates-id/L3", "emirates-id/L3-scan", "emirates-id/L3-scan-unlinked"]),
  evaluationId: id, datasetId: id, datasetRevision: id, profileRulesHash: digest, schemaHash: digest,
  rulesRevision: revision, promptRevision: revision, providerId: id, providerModel: revision,
  providerRevision: z.iso.datetime({ offset: true }),
});
const instant = z.iso.datetime({ offset: true });
const retainedEidRelease = eidRelease.extend({
  reviewRevision: z.literal("dms-intake-review/2"), serviceContract: z.undefined().optional(),
  expiresAt: instant.optional(),
});
const currentEidRelease = eidRelease.extend({
  reviewRevision: z.literal("dms-intake-review/3"), validFrom: instant, expiresAt: instant,
  serviceContract: z.strictObject({
    adapter: z.literal("eid-physical-original/1"), action: z.literal("compare_and_file"),
    typeCode: z.literal("EMIRATES_ID"), authorization: z.literal("qualified_cohort"),
    policyRevision: id, companyId: id, branchId: id, worker: scopeSchema.shape.serviceId,
    runId: z.uuid(), controlVersion: scopeSchema.shape.controlVersion,
    profileRevision: digest, sourceHash: digest, typeId: id, intakeId: id, resultId: id,
  }),
});
// The standing route has its own contract. It never upgrades a retained /2
// or /3 receipt and never accepts policy fields supplied by the HTTP caller.
const machineRelease = z.strictObject({
  subjectLinkMode: z.literal("deferred"), reviewRevision: z.literal("dms-intake-review/4"),
  // Only an explicit null on a standing claim means valid until revoked.
  validFrom: instant, expiresAt: instant.nullable(),
  serviceContract: currentEidRelease.shape.serviceContract.extend({
    adapter: z.literal("dms-machine-verification/1"), action: z.literal("file"),
    typeCode: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/), authorization: z.literal("standing"),
    operationId: z.uuid(), fence: id, batchId: z.uuid(), evidenceDigest: digest,
  }),
});
type Scope = z.infer<typeof scopeSchema>;
type Claim = z.infer<typeof claimSchema>;
type Outcome = { status: "idle" | "filed" | "held" | "unconfirmed" | "denied" | "lifecycle_rearmed" };
const held = { status: "held" } as const;
const unconfirmed = { status: "unconfirmed" } as const;

function boundInput(value: unknown, claim: Claim, scope: Scope) {
  const parsed = aiApprovalInputSchema.safeParse(value);
  if (!parsed.success) return null;
  const request = parsed.data;
  if (request.uploadSessionId !== claim.intakeId || request.aiResultId !== claim.resultId ||
      request.documentTypeId !== claim.typeId || request.owningCompanyId !== scope.companyId ||
      request.owningBranchId !== scope.branchId || request.prepared !== undefined ||
      request.confidentialityLevel !== "hr" || request.allowDuplicate !== false ||
      request.links.length || request.partyId != null) return null;
  return request;
}

function qualifiedType(claim: Claim, scope: Scope, release: unknown) {
  const retained = retainedEidRelease.safeParse(release);
  if (retained.success) {
    return retained.data.expiresAt && Date.parse(retained.data.expiresAt) <= Date.now() ? null : "EMIRATES_ID";
  }
  const parsed = z.union([currentEidRelease, machineRelease]).safeParse(release);
  if (!parsed.success) return null;
  const { serviceContract: policy, validFrom, expiresAt } = parsed.data;
  const now = Date.now();
  if (policy.authorization === "standing" &&
      (policy.operationId !== claim.operationId || policy.fence !== claim.fence)) return null;
  if (Date.parse(validFrom) > now || (expiresAt !== null && Date.parse(expiresAt) <= now) ||
      policy.companyId !== scope.companyId || policy.branchId !== scope.branchId ||
      policy.worker !== scope.serviceId || policy.controlVersion !== scope.controlVersion ||
      policy.runId !== scope.runId || policy.profileRevision !== claim.profileRevision ||
      policy.typeId !== claim.typeId || policy.intakeId !== claim.intakeId ||
      policy.resultId !== claim.resultId || policy.sourceHash !== claim.sourceHash) return null;
  return policy.typeCode;
}

function boundSnapshot(value: unknown, claim: Claim, scope: Scope, typeCode: string) {
  const prepared = aiApprovalPreparationSchema.safeParse(value);
  if (!prepared.success || prepared.data.operation_id !== claim.operationId) return null;
  const { snapshot } = prepared.data;
  const { source } = snapshot;
  if (snapshot.content_sha256 !== claim.sourceHash || source.sha256_hash?.toLowerCase() !== claim.sourceHash ||
      source.id !== claim.intakeId || source.ai_result_id !== claim.resultId ||
      snapshot.analysis_result_id !== claim.resultId || !snapshot.analysis_fingerprint ||
      snapshot.type.id !== claim.typeId || snapshot.type.type_code !== typeCode ||
      !(claim.release.reviewRevision === "dms-intake-review/4"
        ? ["company", "internal", "hr"].includes(snapshot.type.default_confidentiality)
        : snapshot.type.default_confidentiality === "hr") ||
      source.owning_company_id !== scope.companyId || source.owning_branch_id !== scope.branchId) return null;
  return snapshot;
}

function failure(error: unknown): Outcome {
  if (z.object({ code: z.literal("42501") }).safeParse(error).success) return { status: "denied" };
  return z.object({ code: z.enum(["22023", "PT409"]) }).safeParse(error).success ? held : unconfirmed;
}

/** Called inside the authenticated Review request. Only the database can select
 * a filing operation. A transport failure must never allocate a new one. */
export async function runDmsFourServiceFiling(input: Scope, signal: AbortSignal): Promise<Outcome> {
  const scope = scopeSchema.safeParse(input);
  if (!scope.success) return held;
  try {
    signal.throwIfAborted();
    const client = await createClient();
    const rpc = async (name: string, params: Record<string, unknown>): Promise<unknown> => {
      const { data, error } = await client.rpc(name, params).retry(false);
      if (error) throw error;
      return data;
    };
    const { companyId, branchId, serviceId, controlVersion, runId, leaseToken } = scope.data;
    signal.throwIfAborted();
    const acquired = await rpc("dms_four_claim_service_filing", {
      p_company: companyId, p_branch: branchId, p_worker: serviceId, p_control_version: controlVersion,
      p_run: runId, p_run_token: leaseToken,
    });
    if (acquired === null) return { status: "idle" };
    const nonFiling = z.strictObject({ status: z.enum(["denied", "lifecycle_rearmed"]) }).safeParse(acquired);
    if (nonFiling.success) return nonFiling.data;
    if (z.object({ status: z.literal("reconciliation_required") }).strict().safeParse(acquired).success) return unconfirmed;
    const parsed = claimSchema.safeParse(acquired);
    if (!parsed.success) {
      return z.object({ receiptOnly: z.literal(true) }).safeParse(acquired).success ? unconfirmed : held;
    }
    const claim = parsed.data;
    const { operationId, fence } = claim;
    const lease = { p_operation: operationId, p_fence: fence };

    // Acknowledge only a verified native receipt, including after a lost response.
    // A disconnect during a native write must not interrupt this reconciliation.
    async function readAndAcknowledgeReceipt(reported?: AiApprovalResult): Promise<Outcome | null> {
      try {
        const value = await rpc("dms_four_read_filing_receipt", { p_operation: operationId });
        if (value === null) return null;
        const parsedReceipt = aiApprovalReceiptSchema.safeParse(value);
        if (!parsedReceipt.success) return unconfirmed;
        const receipt = parsedReceipt.data;
        if (receipt.operation_id !== operationId || receipt.upload_session_id !== claim.intakeId ||
            !receipt.documentNo.trim()) return unconfirmed;
        if (reported?.success) {
          const acknowledged = aiApprovalReceiptSchema.safeParse(reported.data);
          // A read-back can carry a different replay flag from the first commit.
          if (!acknowledged.success ||
              !isDeepStrictEqual({ ...acknowledged.data, replayed: receipt.replayed }, receipt)) return unconfirmed;
        } else if (reported?.retained && (reported.retained.documentId !== receipt.documentId ||
                   reported.retained.documentNo !== receipt.documentNo)) return unconfirmed;
        if (await rpc("dms_four_ack_service_filing", { p_operation: operationId }) !== true) return unconfirmed;
        return { status: "filed" };
      } catch {
        return unconfirmed;
      }
    }

    const recovered = await readAndAcknowledgeReceipt();
    if (recovered) return recovered;
    // Completed operations confer no authority to read inputs or repeat filing.
    if (claim.receiptOnly) return unconfirmed;
    // A completed operation remains recoverable after policy expiry. Only a
    // new write needs a full, supported native evidence contract.
    const { release } = claim;
    const typeCode = qualifiedType(claim, scope.data, release);
    if (!typeCode) return held;
    const readInput = async () => {
      signal.throwIfAborted();
      return boundInput(await rpc("dms_four_read_filing_input", lease), claim, scope.data);
    };
    const request = await readInput();
    if (!request) return held;
    if (release.reviewRevision === "dms-intake-review/4") {
      // F07 binds confirmation to this Review session. Fill's earlier
      // attestation and the review receipt cannot attest the current bytes.
      signal.throwIfAborted();
      const { plan, proof } = await verifyAndAttestIntakeSource(client, createAdminClient(), claim.intakeId);
      const { source } = plan;
      if (source.id !== claim.intakeId || source.company !== companyId || source.branch !== branchId ||
          source.owner === plan.actorId || source.sha256?.toLowerCase() !== claim.sourceHash ||
          proof.sha256 !== claim.sourceHash || proof.size !== source.size) return held;
    }
    if (!isDeepStrictEqual(request, await readInput()) ||
        qualifiedType(claim, scope.data, release) !== typeCode) return held;
    signal.throwIfAborted();
    try {
      if (await rpc("dms_four_confirm_filing", { ...lease, p_request: request }) !== true) return held;
      signal.throwIfAborted();
      if (qualifiedType(claim, scope.data, release) !== typeCode) return held;
      const approve = (body: typeof request) => release.reviewRevision === "dms-intake-review/4"
        ? approveDmsFourNumberedIntake(body, operationId, fence, typeCode)
        : approveDmsFourNumberedIntake(body, operationId, fence);
      let result = await approve(request);
      // Only an explicit read-only preparation permits the one numbered write.
      if (!result.success && result.prepared && !result.uncertain && !result.retained &&
          !result.recoveryRequired && !result.preparationRejected) {
        const snapshot = boundSnapshot(result.prepared, claim, scope.data, typeCode);
        if (!snapshot || qualifiedType(claim, scope.data, release) !== typeCode) return held;
        signal.throwIfAborted();
        result = await approve({ ...request, prepared: snapshot });
      }
      const observed = await readAndAcknowledgeReceipt(result);
      if (observed) return observed;
      return result.success || result.uncertain || result.retained || result.recoveryRequired ? unconfirmed : held;
    } catch (error) {
      return await readAndAcknowledgeReceipt() ?? failure(error);
    }
  } catch (error) {
    return failure(error);
  }
}
