import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import { hasPermissionsInScope } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { prepareIntakeSource } from "./dms-intake-source-attestation";
import { readVerifiedIntakeSource } from "./dms-verified-intake-source";

const id = z.int().positive();
const sourceHash = z.string().regex(/^[a-f0-9]{64}$/);
const token = (maxBytes: number) => z.string().refine(value =>
  value.length > 0 && value === value.trim() && Buffer.byteLength(value) <= maxBytes &&
  [...value].every(character => character.charCodeAt(0) >= 32));
const reviewedEntry = z.strictObject({
  sourceKey: token(1024),
  sourceVersion: token(512),
  intakeId: id,
  resultId: id.nullable(),
  sourceHash,
  original: z.strictObject({ id: z.uuid().transform(value => value.toLowerCase()), version: token(512) }),
});
const reviewedManifest = z.strictObject({
  companyId: id,
  branchId: id,
  sessions: z.array(reviewedEntry).min(1).max(100),
});
const intakeRow = z.object({
  id,
  owning_company_id: id,
  owning_branch_id: id,
  status: z.string(),
  intake_status: z.string(),
  ai_result_id: id.nullable(),
  sha256_hash: z.string().nullable(),
  updated_at: z.iso.datetime({ offset: true }),
  document_id: id.nullable(),
  batch_id: id.nullable(),
  temp_cleaned_at: z.string().nullable(),
  is_duplicate: z.boolean(),
});

type ReviewedEntry = z.infer<typeof reviewedEntry>;
type Scope = Pick<z.infer<typeof reviewedManifest>, "companyId" | "branchId">;
type HoldReason = "source_or_intake_unavailable" | "retained_intake_changed" | "original_unverified" |
  "retained_analysis_unverified" | "retained_analysis_revisions_unverified" | "verification_unavailable";
type InventoryRow = {
  sourceKey: string;
  sourceVersion: string;
  intakeId: number;
} & (
  { status: "ready"; stage: "ai_fill"; resultId: null; sourceHash: string; original: ReviewedEntry["original"] } |
  { status: "held"; reason: HoldReason }
);

export type DmsFourRetainedInventory =
  | { status: "ready"; sessions: InventoryRow[] }
  | { status: "invalid" | "denied" | "unconfirmed" };

function canInspect(ctx: AuthContext, scope: Scope) {
  // The retained HR manifest includes originals that have not yet been classified.
  return hasPermissionsInScope(ctx, [
    "dms.agents.operate", "dms.documents.view", "dms.documents.preview",
    "dms.documents.upload", "dms.documents.review_ai", "dms.documents.view.hr",
  ], scope.companyId, scope.branchId);
}

async function isActiveScope(client: SupabaseClient, scope: Scope) {
  const { companyId, branchId } = scope;
  const [company, branch] = await Promise.all([
    client.from("owner_companies").select("id").eq("id", companyId).eq("status", "active").maybeSingle(),
    client.from("branches").select("id,owner_company_id").eq("id", branchId)
      .eq("owner_company_id", companyId).eq("status", "active").maybeSingle(),
  ]);
  if (company.error || branch.error) throw Error("Unable to verify active DMS scope.");
  return company.data?.id === companyId && branch.data?.id === branchId && branch.data.owner_company_id === companyId;
}

async function readIntake(client: SupabaseClient, scope: Scope, entry: ReviewedEntry) {
  const response = await client.from("dms_upload_sessions")
    .select("id,owning_company_id,owning_branch_id,status,intake_status,ai_result_id,sha256_hash,updated_at,document_id,batch_id,temp_cleaned_at,is_duplicate")
    .eq("id", entry.intakeId).eq("owning_company_id", scope.companyId).eq("owning_branch_id", scope.branchId)
    .is("deleted_at", null).maybeSingle();
  if (response.error) throw Error("Unable to verify retained intake.");
  return response.data === null ? null : intakeRow.parse(response.data);
}

async function inspectOriginal(
  client: SupabaseClient, actorId: number, scope: Scope, entry: ReviewedEntry, signal?: AbortSignal,
): Promise<InventoryRow | null> {
  const { sourceKey, sourceVersion, intakeId, resultId, sourceHash, original } = entry;
  const reference = { sourceKey, sourceVersion, intakeId };
  const hold = (reason: HoldReason): InventoryRow => ({ ...reference, status: "held", reason });
  signal?.throwIfAborted();
  const intake = await readIntake(client, scope, entry);
  if (!intake) return hold("source_or_intake_unavailable");
  if (intake.id !== intakeId || intake.owning_company_id !== scope.companyId || intake.owning_branch_id !== scope.branchId ||
      intake.ai_result_id !== resultId || intake.sha256_hash?.toLowerCase() !== sourceHash ||
      intake.status !== "uploaded" || intake.intake_status !== (resultId === null ? "uploaded" : "review_pending") ||
      intake.document_id !== null || intake.batch_id !== null || intake.temp_cleaned_at !== null || intake.is_duplicate) {
    return hold("retained_intake_changed");
  }

  const plan = await prepareIntakeSource(client, intakeId).catch(() => null);
  if (!plan || plan.actorId !== actorId || plan.source.company !== scope.companyId ||
      plan.source.branch !== scope.branchId || plan.source.sha256?.toLowerCase() !== sourceHash ||
      (plan.source.expiry !== null && !(Date.parse(plan.source.expiry) > Date.now()))) {
    return hold("source_or_intake_unavailable");
  }
  // Recheck each original before the privileged read. A revoked grant stops the entire inventory.
  const fresh = await getAuthContext();
  if (fresh.profile?.id !== actorId || !canInspect(fresh, scope) || !await isActiveScope(client, scope)) return null;
  signal?.throwIfAborted();
  const verified = await readVerifiedIntakeSource(createAdminClient().storage.from("dms-temp"), plan.source).catch(() => null);
  signal?.throwIfAborted();
  if (!verified || verified.proof.sha256 !== sourceHash || verified.object.id !== original.id ||
      verified.object.version !== original.version) {
    return hold("original_unverified");
  }
  const current = await readIntake(client, scope, entry);
  const readmitted = await prepareIntakeSource(client, intakeId).catch(() => null);
  if (JSON.stringify(current) !== JSON.stringify(intake) || JSON.stringify(readmitted) !== JSON.stringify(plan)) {
    return hold("retained_intake_changed");
  }
  if (resultId !== null) {
    const result = await client.from("dms_ai_extraction_results").select("id,upload_session_id,ai_status")
      .eq("id", resultId).eq("upload_session_id", intakeId).eq("ai_status", "pending_review").maybeSingle();
    if (result.error) throw Error("Unable to verify retained analysis.");
    if (result.data?.id !== resultId || result.data.upload_session_id !== intakeId || result.data.ai_status !== "pending_review") {
      return hold("retained_analysis_unverified");
    }
    // An existing AI result alone does not establish its released profile and
    // policy revisions. Keep it out of the import until both are evidenced.
    return hold("retained_analysis_revisions_unverified");
  }
  return { ...reference, status: "ready", stage: "ai_fill", resultId, sourceHash, original };
}

/** Check a reviewed private manifest using the signed-in operator and the
 * existing F07 scope and source access rules. The returned candidates are a
 * point-in-time inventory. Native reconciliation must recheck them under lock.
 */
export async function readDmsFourRetainedIntakes(
  ctx: AuthContext, input: unknown, signal?: AbortSignal,
): Promise<DmsFourRetainedInventory> {
  const parsed = reviewedManifest.safeParse(input);
  if (!parsed.success) return { status: "invalid" };
  const { companyId, branchId, sessions } = parsed.data;
  const sourceVersions = new Set(sessions.map(entry => JSON.stringify([entry.sourceKey, entry.sourceVersion])));
  if (sourceVersions.size !== sessions.length || new Set(sessions.map(entry => entry.intakeId)).size !== sessions.length ||
      new Set(sessions.map(entry => entry.original.id)).size !== sessions.length) {
    return { status: "invalid" };
  }
  const scope = { companyId, branchId };
  if (!ctx.profile || !canInspect(ctx, scope)) return { status: "denied" };
  try {
    signal?.throwIfAborted();
    const client = await createClient();
    if (!await isActiveScope(client, scope)) return { status: "denied" };
    const inspected: InventoryRow[] = [];
    for (const entry of sessions) {
      const row = await inspectOriginal(client, ctx.profile.id, scope, entry, signal).catch((): InventoryRow => {
        signal?.throwIfAborted();
        return { sourceKey: entry.sourceKey, sourceVersion: entry.sourceVersion, intakeId: entry.intakeId,
          status: "held", reason: "verification_unavailable" };
      });
      if (row === null) return { status: "denied" };
      inspected.push(row);
    }
    signal?.throwIfAborted();
    const current = await getAuthContext();
    if (current.profile?.id !== ctx.profile.id || !canInspect(current, scope) ||
        !await isActiveScope(client, scope)) return { status: "denied" };
    signal?.throwIfAborted();
    return { status: "ready", sessions: inspected };
  } catch {
    signal?.throwIfAborted();
    return { status: "unconfirmed" };
  }
}
