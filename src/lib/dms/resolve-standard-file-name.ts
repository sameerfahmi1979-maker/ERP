/**
 * Resolves standard DMS file name inputs from intake / document context.
 * Pure resolution — no Supabase; server actions supply DB lookups.
 */

import {
  buildDmsStandardFileName,
  formatOwnerSegment,
  formatVehicleOwnerSegment,
  getExtensionFromFilename,
  resolveDocNoFromDescription,
  resolveDocNoFromExistingFilename,
  resolveDocNoFromFields,
  resolveOwnerFromAiContext,
  resolveOwnerFromExistingFilename,
  sanitizeStandardFileName,
  type AiOwnerHints,
  type BuildDmsStandardFileNameInput,
} from "@/lib/dms/standard-file-name";

export type StandardFileNameResolveContext = {
  typeCode: string;
  requiresExpiryTracking?: boolean;
  expiryDate?: string | null;
  documentNo?: string | null;
  originalFilename: string;
  /** MIME type used as fallback for file extension when originalFilename has no extension */
  mimeType?: string | null;
  extractedFields?: Record<string, unknown> | null;
  metadataValues?: Record<string, unknown>;
  ownerName?: string | null;
  entityType?: string | null;
  entityId?: number | null;
  plateNumber?: string | null;
  standardFileNameOverride?: string | null;
  aiOwnerHints?: AiOwnerHints;
};

function mergeFieldMaps(
  extracted?: Record<string, unknown> | null,
  metadata?: Record<string, unknown>
): Record<string, unknown> {
  return { ...(extracted ?? {}), ...(metadata ?? {}) };
}

/** Build metadata field_code map from approve-form metadata array. */
export function metadataValuesToFieldMap(
  metadataValues: Array<{ definitionId: number; rawValue: string }>,
  definitions: Array<{ id: number; field_code: string }>
): Record<string, unknown> {
  const defById = new Map(definitions.map((d) => [d.id, d.field_code]));
  const out: Record<string, unknown> = {};
  for (const v of metadataValues) {
    const code = defById.get(v.definitionId);
    if (code && v.rawValue?.trim()) out[code] = v.rawValue.trim();
  }
  return out;
}

export function resolveStandardFileNameInput(
  ctx: StandardFileNameResolveContext
): BuildDmsStandardFileNameInput {
  const fields = mergeFieldMaps(ctx.extractedFields, ctx.metadataValues);
  const extension = getExtensionFromFilename(ctx.originalFilename, ctx.mimeType);
  const code = ctx.typeCode.trim().toUpperCase();
  const isQatarPermit = code === "FOREIGN_IMMIGRATION_CREDENTIAL" && fields.issuer_country === "QA"
    && fields.credential_kind === "residence_permit";
  const typeCode = isQatarPermit ? "QATAR_RESIDENCY_PERMIT" : ctx.typeCode;
  const specificHolder = isQatarPermit ? fields.holder_name_printed_en
    : code === "RESIDENCE_VISA" ? fields.holder_name_en : undefined;

  // Owner resolution — priority order:
  // 1. Explicit ownerName from DB entity lookup (party/employee/vehicle)
  // 2. AI-extracted fields or AI description/title hints
  // 3. Existing filename parsing (retroactive rename safety net)
  // 4. Final fallback: "Unknown_Owner"
  let ownerName =
    ctx.ownerName?.trim() ||
    (typeof specificHolder === "string" && specificHolder.trim()) ||
    resolveOwnerFromAiContext(fields, ctx.aiOwnerHints) ||
    resolveOwnerFromExistingFilename(ctx.originalFilename, ctx.typeCode) ||
    "Unknown_Owner";

  if (
    !ctx.ownerName &&
    (ctx.entityType === "vehicle" || ctx.entityType === "fleet_asset") &&
    ctx.plateNumber
  ) {
    ownerName = formatVehicleOwnerSegment(ctx.plateNumber);
  } else {
    ownerName = formatOwnerSegment(ownerName);
  }

  // Doc-no resolution — priority order:
  // 1. Structured metadata / AI-extracted fields
  // 2. AI description prose (e.g. "ID: 784-…" patterns)
  // 3. Existing filename parsing
  // 4. DMS internal document_no fallback (already handled inside resolveDocNoFromFields)
  let docNo = resolveDocNoFromFields(typeCode, fields, ctx.documentNo ?? null);
  // Residence Visa has a dedicated visa number. Narrative and legacy filenames
  // may contain a supporting passport or personal identifier in that position.
  if (docNo === "DMS-Unknown" && code !== "RESIDENCE_VISA" && code !== "TEMPORARY_WORK_PERMIT" && !isQatarPermit) {
    docNo = resolveDocNoFromDescription(ctx.aiOwnerHints?.suggestedDescription)
      ?? resolveDocNoFromExistingFilename(ctx.originalFilename, ctx.typeCode)
      ?? docNo;
  }

  return {
    typeCode,
    ownerName,
    docNo,
    expiryDate: ctx.expiryDate ?? null,
    extension,
    requiresExpiryTracking: ctx.requiresExpiryTracking,
    documentNo: ctx.documentNo ?? null,
  };
}

export function resolveStandardFileName(ctx: StandardFileNameResolveContext): string {
  if (ctx.standardFileNameOverride?.trim()) {
    return sanitizeStandardFileName(ctx.standardFileNameOverride.trim());
  }
  return buildDmsStandardFileName(resolveStandardFileNameInput(ctx));
}
