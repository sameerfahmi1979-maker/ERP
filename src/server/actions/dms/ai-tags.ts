"use server";
import {markRetryProviderStarted} from "@/server/mobile/dms-v5/orchestration-receipt";
import {readAllPages} from "@/server/reads/all-pages";

/**
 * DMS 12.4 — AI Tag Suggestions Server Actions
 *
 * Suggests DMS tags for a document using AI + existing tag list.
 * Suggestions are stored as pending in dms_ai_tag_suggestions.
 * Humans must explicitly accept or reject each suggestion.
 *
 * Hard rules:
 *  - Tags are NEVER auto-applied.
 *  - Prompts, content text, and raw AI responses are NEVER logged.
 *  - DMS_AUTO_TAGS feature flag must be enabled.
 *  - Duplicate pending suggestions for the same document+tag are prevented.
 */

import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { logAudit } from "@/server/actions/audit";
import { getDmsAiProvider } from "@/lib/dms/ai/factory";
import { checkDocumentConfidentialityAccess } from "@/lib/dms/document-access";
import { revalidatePath } from "next/cache";
import { logDmsAiUsage } from "@/lib/ai/observability/log-dms-ai-usage";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
};

export type DmsTagSuggestionRow = {
  id: number;
  documentId: number;
  tagId: number | null;
  suggestedTagName: string | null;
  confidence: number | null;
  reason: string | null;
  status: "pending" | "accepted" | "rejected" | "superseded";
  createdAt: string;
  reviewedAt: string | null;
};

// ── Constants ─────────────────────────────────────────────────────────────────

const TAG_CONTENT_MAX_CHARS = 2_000;
const TAG_PROMPT_VERSION = "v1.0";
const MAX_TAG_SUGGESTIONS = 5;
const NO_SITE_TAG_MESSAGE = "The current catalogue has no controlled site tag for Emirates ID.";

// ── Feature flag ──────────────────────────────────────────────────────────────

async function isDmsAutoTagsEnabled(): Promise<boolean> {
  try {
    const supabase = await createClient();
    const { data } = await supabase
      .from("erp_ai_feature_flags")
      .select("is_enabled")
      .eq("feature_code", "DMS_AUTO_TAGS")
      .single();
    return (data as { is_enabled?: boolean } | null)?.is_enabled ?? false;
  } catch {
    return false;
  }
}

// ── Permission helpers ─────────────────────────────────────────────────────────

function canEditDoc(ctx: Awaited<ReturnType<typeof getAuthContext>>) {
  return (
    hasPermission(ctx, "dms.documents.edit") ||
    hasPermission(ctx, "dms.admin") ||
    ctx.roleCodes.includes("system_admin")
  );
}

async function readTagDocumentType(
  supabase: Awaited<ReturnType<typeof createClient>>, documentId: number,
): Promise<string | null> {
  const { data, error } = await supabase.from("dms_documents")
    .select("dms_document_types!left(type_code)").eq("id", documentId).is("deleted_at", null).single();
  const type = z.object({ type_code: z.string().min(1) }).safeParse(data?.dms_document_types);
  return error || !type.success ? null : type.data.type_code;
}

async function readTagSuggestionAcceptanceBlocker(
  supabase: Awaited<ReturnType<typeof createClient>>, documentId: number,
): Promise<string | null> {
  const typeCode = await readTagDocumentType(supabase, documentId);
  if (!typeCode) return "The current document type could not be confirmed.";
  return typeCode === "EMIRATES_ID" ? NO_SITE_TAG_MESSAGE : null;
}

// ── Zod schema for AI tag suggestions ─────────────────────────────────────────

const TagSuggestionsSchema = z.object({
  suggestions: z
    .array(
      z.object({
        tagId: z.number().nullable(),
        tagName: z.string(),
        confidence: z.number().min(0).max(1),
        reason: z.string(),
      })
    )
    .max(MAX_TAG_SUGGESTIONS),
});

// ── Tag suggestion prompt ──────────────────────────────────────────────────────

function buildTagSystemPrompt(availableTags: { id: number; tag_name: string }[]): string {
  const tagList = availableTags
    .map((t) => `  - ID ${t.id}: ${t.tag_name}`)
    .join("\n");

  return `You are a document tag suggestion assistant for the Alliance Gulf ERP Document Management System (UAE).

AVAILABLE TAGS:
${tagList}

TASK: Suggest up to ${MAX_TAG_SUGGESTIONS} relevant tags for the document described below.

RULES:
- Prefer existing tags (use their exact ID and name).
- If a relevant tag does not exist in the list, return tagId: null and suggest a new tag name.
- Confidence must be between 0.0 and 1.0.
- Only suggest tags that clearly apply to this document.
- Do NOT suggest more than ${MAX_TAG_SUGGESTIONS} tags.
- Return ONLY a JSON object with a "suggestions" array.
- No markdown. No explanation. JSON only.

Each suggestion has: tagId (number or null), tagName (string), confidence (0.0-1.0), reason (string).`;
}

function buildTagUserMessage(params: {
  documentNo: string;
  title: string;
  typeName: string | null;
  categoryName: string | null;
  aiSummary: string | null;
  contentSnippet: string | null;
  existingTagNames: string[];
}): string {
  const parts: string[] = [];
  parts.push(`DOCUMENT: ${params.documentNo} — ${params.title}`);
  if (params.typeName) parts.push(`TYPE: ${params.typeName}`);
  if (params.categoryName) parts.push(`CATEGORY: ${params.categoryName}`);
  if (params.existingTagNames.length > 0) {
    parts.push(`EXISTING TAGS: ${params.existingTagNames.join(", ")}`);
  }
  if (params.aiSummary) parts.push(`SUMMARY: ${params.aiSummary.substring(0, 600)}`);
  if (params.contentSnippet) parts.push(`CONTENT SNIPPET: ${params.contentSnippet}`);
  return parts.join("\n");
}

// ── suggestDmsDocumentTags ─────────────────────────────────────────────────────

export async function suggestDmsDocumentTags(
  documentId: number
): Promise<ActionResult<DmsTagSuggestionRow[]> & { reason?: "no_controlled_site_tag" }> {
  const ctx = await getAuthContext();
  if (!canEditDoc(ctx)) {
    return { success: false, error: "Permission denied." };
  }

  const docIdParsed = z.number().int().positive().safeParse(documentId);
  if (!docIdParsed.success) {
    return { success: false, error: "Invalid document ID." };
  }

  try {
    const supabase = await createClient();
    const editAccess = await checkDocumentConfidentialityAccess(supabase, documentId, ctx, "dms.documents.edit");
    if (!editAccess.allowed) return { success: false, error: "Permission denied." };

    const typeCode = await readTagDocumentType(supabase, documentId);
    if (!typeCode) {
      return { success: false, error: "The current document type could not be confirmed." };
    }
    if (typeCode === "EMIRATES_ID") {
      return { success: true, data: [], reason: "no_controlled_site_tag" };
    }
    if (!(await isDmsAutoTagsEnabled())) {
      return { success: false, error: "AI Tag Suggestions feature is currently disabled." };
    }
    const { provider, configId } = await getDmsAiProvider();
    if (!provider.isConfigured()) {
      return { success: false, error: "AI provider is not configured." };
    }

    // Load document
    const { data: doc, error: docError } = await supabase
      .from("dms_documents")
      .select(
        `id, document_no, title, ai_summary,
         dms_document_types!left(name_en, type_code),
         dms_document_categories!left(name_en)`
      )
      .eq("id", documentId)
      .is("deleted_at", null)
      .single();

    if (docError || !doc) {
      return { success: false, error: "Document not found." };
    }

    const docRow = doc as unknown as {
      id: number;
      document_no: string;
      title: string;
      ai_summary: string | null;
      dms_document_types: { name_en: string; type_code: string } | null;
      dms_document_categories: { name_en: string } | null;
    };

    if (docRow.dms_document_types?.type_code !== typeCode) {
      return { success: false, error: "The document type changed. Refresh before generating suggestions." };
    }

    // Load existing tags on this document
    const { data: existingDocTags } = await supabase
      .from("dms_document_tags")
      .select("tag_id, dms_tags!inner(tag_name)")
      .eq("document_id", documentId);

    const existingTagNames = (existingDocTags ?? []).map(
      (t) => ((t as { dms_tags?: { tag_name?: string } | null }).dms_tags?.tag_name) ?? ""
    ).filter(Boolean);

    const existingTagIds = new Set(
      (existingDocTags ?? []).map((t) => (t as { tag_id: number }).tag_id)
    );

    // Load all available active tags
    const { data: allTags } = await supabase
      .from("dms_tags")
      .select("id, tag_name")
      .eq("is_active", true)
      .is("deleted_at", null)
      .limit(100);

    const availableTags = (allTags ?? []) as { id: number; tag_name: string }[];

    // Load a snippet of content_text
    const { data: contentRow } = await supabase
      .from("dms_document_content")
      .select("content_text")
      .eq("document_id", documentId)
      .single();

    const rawContent =
      (contentRow as { content_text?: string | null } | null)?.content_text ?? null;
    const contentSnippet = rawContent
      ? rawContent.substring(0, TAG_CONTENT_MAX_CHARS)
      : null;

    // Call AI
    const tagStartMs = Date.now();
    markRetryProviderStarted();
    const result = await provider.callStructuredCompletion(
      buildTagSystemPrompt(availableTags),
      buildTagUserMessage({
        documentNo: docRow.document_no,
        title: docRow.title,
        typeName: docRow.dms_document_types?.name_en ?? null,
        categoryName: docRow.dms_document_categories?.name_en ?? null,
        aiSummary: docRow.ai_summary,
        contentSnippet,
        existingTagNames,
      }),
      { maxTokens: 500, temperature: 0.1 }
    );
    const tagDurationMs = Date.now() - tagStartMs;

    const parsed = JSON.parse(result.rawJson) as unknown;
    const validated = TagSuggestionsSchema.safeParse(parsed);
    if (!validated.success) {
      return { success: false, error: "AI returned unexpected tag suggestion format." };
    }

    // Mark existing pending suggestions as superseded
    await supabase
      .from("dms_ai_tag_suggestions")
      .update({ status: "superseded", updated_at: new Date().toISOString() })
      .eq("document_id", documentId)
      .eq("status", "pending");

    // Insert new suggestions (skip tags already applied)
    const userId = (ctx.profile?.id as number | undefined) ?? null;
    const toInsert = validated.data.suggestions
      .filter((s) => !existingTagIds.has(s.tagId ?? -1))
      .map((s) => ({
        document_id: documentId,
        tag_id: s.tagId,
        suggested_tag_name: s.tagName,
        confidence: s.confidence,
        reason: s.reason,
        status: "pending" as const,
        suggested_by_user_id: userId,
      }));

    if (toInsert.length === 0) {
      return { success: true, data: [] };
    }

    const { data: inserted, error: insertError } = await supabase
      .from("dms_ai_tag_suggestions")
      .insert(toInsert)
      .select("id, document_id, tag_id, suggested_tag_name, confidence, reason, status, created_at, reviewed_at");

    if (insertError) {
      return { success: false, error: "Failed to save tag suggestions." };
    }

    // Log AI usage
    void logDmsAiUsage({
      providerConfigId: configId ?? null,
      featureArea: "DMS_AUTO_TAGS",
      operationType: "tag_suggestion",
      modelId: result.model,
      status: "success",
      inputTokenCount: result.promptTokens ?? null,
      outputTokenCount: result.completionTokens ?? null,
      durationMs: tagDurationMs,
      documentId,
      createdBy: (ctx.profile?.id as number | undefined) ?? null,
      metadata: {
        input_char_count: docRow.title.length + (docRow.ai_summary?.length ?? 0),
        output_char_count: result.rawJson.length,
        prompt_version: TAG_PROMPT_VERSION,
        result_count: toInsert.length,
      },
    });

    await logAudit({
      module_code: "DMS",
      action: "dms_tag_suggestions_generated",
      
      entity_name: "dms_ai_tag_suggestions",
      entity_id: documentId,
      entity_reference: docRow.document_no,
      new_values: { suggestion_count: toInsert.length },
    });

    const rows: DmsTagSuggestionRow[] = (inserted ?? []).map((r) => ({
      id: (r as { id: number }).id,
      documentId: (r as { document_id: number }).document_id,
      tagId: (r as { tag_id: number | null }).tag_id,
      suggestedTagName: (r as { suggested_tag_name: string | null }).suggested_tag_name,
      confidence: (r as { confidence: number | null }).confidence,
      reason: (r as { reason: string | null }).reason,
      status: (r as { status: string }).status as DmsTagSuggestionRow["status"],
      createdAt: (r as { created_at: string }).created_at,
      reviewedAt: (r as { reviewed_at: string | null }).reviewed_at,
    }));

    return { success: true, data: rows };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Tag suggestion failed.",
    };
  }
}

// ── getDmsTagSuggestions ───────────────────────────────────────────────────────

export async function getDmsTagSuggestions(
  documentId: number
): Promise<ActionResult<DmsTagSuggestionRow[]>> {
  const ctx = await getAuthContext();
  if (!hasPermission(ctx, "dms.documents.view")) {
    return { success: false, error: "Permission denied." };
  }

  try {
    const supabase = await createClient();
    const data = await readAllPages(async(from,to)=>await supabase
      .from("dms_ai_tag_suggestions")
      .select("id, document_id, tag_id, suggested_tag_name, confidence, reason, status, created_at, reviewed_at",{count:"exact"})
      .eq("document_id", documentId)
      .in("status", ["pending", "accepted", "rejected"])
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .order("id").range(from,to),{identity:row=>row.id,maxRows:10000});


    const rows: DmsTagSuggestionRow[] = (data ?? []).map((r) => ({
      id: (r as { id: number }).id,
      documentId: (r as { document_id: number }).document_id,
      tagId: (r as { tag_id: number | null }).tag_id,
      suggestedTagName: (r as { suggested_tag_name: string | null }).suggested_tag_name,
      confidence: (r as { confidence: number | null }).confidence,
      reason: (r as { reason: string | null }).reason,
      status: (r as { status: string }).status as DmsTagSuggestionRow["status"],
      createdAt: (r as { created_at: string }).created_at,
      reviewedAt: (r as { reviewed_at: string | null }).reviewed_at,
    }));

    return { success: true, data: rows };
  } catch {
    return { success: false, error: "Failed to load tag suggestions." };
  }
}

// ── applyDmsTagSuggestions ─────────────────────────────────────────────────────

export async function applyDmsTagSuggestions(
  documentId: number,
  suggestionIds: number[]
): Promise<ActionResult<{ appliedCount: number }>> {
  const ctx = await getAuthContext();
  if (!canEditDoc(ctx)) {
    return { success: false, error: "Permission denied." };
  }

  const parsed = z
    .object({
      documentId: z.number().int().positive(),
      suggestionIds: z.array(z.number().int().positive()).min(1).max(20),
    })
    .safeParse({ documentId, suggestionIds });

  if (!parsed.success) {
    return { success: false, error: "Invalid input." };
  }

  try {
    const supabase = await createClient();
    const blocker = await readTagSuggestionAcceptanceBlocker(supabase, documentId);
    if (blocker) return { success: false, error: blocker };

    // Load suggestions to apply
    const { data: suggestions, error: loadError } = await supabase
      .from("dms_ai_tag_suggestions")
      .select("id, tag_id, suggested_tag_name")
      .eq("document_id", documentId)
      .in("id", suggestionIds)
      .eq("status", "pending")
      .is("deleted_at", null);

    if (loadError || !suggestions?.length) {
      return { success: false, error: "No pending suggestions found." };
    }

    // Load existing document tag IDs to prevent duplicates
    const { data: existingTags } = await supabase
      .from("dms_document_tags")
      .select("tag_id")
      .eq("document_id", documentId);

    const existingTagIds = new Set(
      (existingTags ?? []).map((t) => (t as { tag_id: number }).tag_id)
    );

    const userId = (ctx.profile?.id as number | undefined) ?? null;
    const now = new Date().toISOString();
    let appliedCount = 0;

    for (const sugg of suggestions as { id: number; tag_id: number | null; suggested_tag_name: string | null }[]) {
      if (!sugg.tag_id) continue; // Cannot apply suggestion without a resolved tag ID
      if (existingTagIds.has(sugg.tag_id)) {
        // Mark as accepted even if already present
        await supabase
          .from("dms_ai_tag_suggestions")
          .update({ status: "accepted", reviewed_by: userId, reviewed_at: now, updated_at: now })
          .eq("id", sugg.id);
        continue;
      }

      // Insert into dms_document_tags
      const { error: tagError } = await supabase
        .from("dms_document_tags")
        .insert({ document_id: documentId, tag_id: sugg.tag_id, created_by: userId });

      if (!tagError) {
        existingTagIds.add(sugg.tag_id);
        appliedCount++;
        await supabase
          .from("dms_ai_tag_suggestions")
          .update({ status: "accepted", reviewed_by: userId, reviewed_at: now, updated_at: now })
          .eq("id", sugg.id);
      }
    }

    await logAudit({
      module_code: "DMS",
      action: "dms_tag_suggestions_applied",
      
      entity_name: "dms_ai_tag_suggestions",
      entity_id: documentId,
      entity_reference: String(documentId),
      new_values: { applied_count: appliedCount, suggestion_ids: suggestionIds },
    });

    revalidatePath(`/dms/documents/${documentId}`);

    return { success: true, data: { appliedCount } };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to apply tag suggestions.",
    };
  }
}

// ── createAndApplyDmsTagSuggestion ─────────────────────────────────────────────

/**
 * For "New" AI tag suggestions (tagId = null): creates the tag in dms_tags and
 * then applies it to the document, marking the suggestion as accepted.
 */
export async function createAndApplyDmsTagSuggestion(
  documentId: number,
  suggestionId: number
): Promise<ActionResult<{ appliedCount: number }>> {
  const ctx = await getAuthContext();
  if (!canEditDoc(ctx)) {
    return { success: false, error: "Permission denied." };
  }

  const parsed = z
    .object({
      documentId: z.number().int().positive(),
      suggestionId: z.number().int().positive(),
    })
    .safeParse({ documentId, suggestionId });

  if (!parsed.success) {
    return { success: false, error: "Invalid input." };
  }

  try {
    const supabase = await createClient();
    const blocker = await readTagSuggestionAcceptanceBlocker(supabase, documentId);
    if (blocker) return { success: false, error: blocker };

    // Load the suggestion
    const { data: sugg, error: suggErr } = await supabase
      .from("dms_ai_tag_suggestions")
      .select("id, document_id, tag_id, suggested_tag_name")
      .eq("id", suggestionId)
      .eq("document_id", documentId)
      .eq("status", "pending")
      .is("deleted_at", null)
      .single();

    if (suggErr || !sugg) {
      return { success: false, error: "Pending suggestion not found." };
    }

    const userId = (ctx.profile?.id as number | undefined) ?? null;
    const now = new Date().toISOString();

    const tagRow = sugg as { id: number; document_id: number; tag_id: number | null; suggested_tag_name: string | null };

    // If suggestion already has a tag_id, delegate to applyDmsTagSuggestions
    if (tagRow.tag_id !== null) {
      return applyDmsTagSuggestions(documentId, [suggestionId]);
    }

    const tagName = tagRow.suggested_tag_name?.trim();
    if (!tagName) {
      return { success: false, error: "Suggestion has no tag name." };
    }

    // Check if a tag with this name already exists (case-insensitive)
    const { data: existing } = await supabase
      .from("dms_tags")
      .select("id")
      .ilike("tag_name", tagName)
      .eq("is_active", true)
      .is("deleted_at", null)
      .limit(1);

    let resolvedTagId: number;

    if (existing && existing.length > 0) {
      resolvedTagId = (existing[0] as { id: number }).id;
    } else {
      // Create new tag
      const { data: newTag, error: createErr } = await supabase
        .from("dms_tags")
        .insert({
          tag_name: tagName,
          is_active: true,
          created_by: userId,
        })
        .select("id")
        .single();

      if (createErr || !newTag) {
        return { success: false, error: `Failed to create tag "${tagName}": ${createErr?.message ?? "unknown error"}` };
      }
      resolvedTagId = (newTag as { id: number }).id;
    }

    // Link tag to suggestion row for traceability
    await supabase
      .from("dms_ai_tag_suggestions")
      .update({ tag_id: resolvedTagId, updated_at: now })
      .eq("id", suggestionId);

    // Apply to document (check for duplicate)
    const { data: existingDocTag } = await supabase
      .from("dms_document_tags")
      .select("tag_id")
      .eq("document_id", documentId)
      .eq("tag_id", resolvedTagId)
      .limit(1);

    if (!existingDocTag || existingDocTag.length === 0) {
      const { error: tagErr } = await supabase
        .from("dms_document_tags")
        .insert({ document_id: documentId, tag_id: resolvedTagId, created_by: userId });

      if (tagErr) {
        return { success: false, error: tagErr.message };
      }
    }

    // Mark suggestion accepted
    await supabase
      .from("dms_ai_tag_suggestions")
      .update({ status: "accepted", reviewed_by: userId, reviewed_at: now, updated_at: now })
      .eq("id", suggestionId);

    await logAudit({
      module_code: "DMS",
      action: "dms_tag_suggestion_created_and_applied",
      entity_name: "dms_ai_tag_suggestions",
      entity_id: documentId,
      entity_reference: String(documentId),
      new_values: { tag_name: tagName, tag_id: resolvedTagId, suggestion_id: suggestionId },
    });

    revalidatePath(`/dms/documents/${documentId}`);

    return { success: true, data: { appliedCount: 1 } };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to create and apply tag suggestion.",
    };
  }
}

// ── rejectDmsTagSuggestions ────────────────────────────────────────────────────

export async function rejectDmsTagSuggestions(
  documentId: number,
  suggestionIds: number[]
): Promise<ActionResult<{ rejectedCount: number }>> {
  const ctx = await getAuthContext();
  if (!canEditDoc(ctx)) {
    return { success: false, error: "Permission denied." };
  }

  const parsed = z
    .object({
      documentId: z.number().int().positive(),
      suggestionIds: z.array(z.number().int().positive()).min(1).max(20),
    })
    .safeParse({ documentId, suggestionIds });

  if (!parsed.success) {
    return { success: false, error: "Invalid input." };
  }

  try {
    const supabase = await createClient();
    const userId = (ctx.profile?.id as number | undefined) ?? null;
    const now = new Date().toISOString();

    const { error } = await supabase
      .from("dms_ai_tag_suggestions")
      .update({ status: "rejected", reviewed_by: userId, reviewed_at: now, updated_at: now })
      .eq("document_id", documentId)
      .in("id", suggestionIds)
      .eq("status", "pending");

    if (error) {
      return { success: false, error: "Failed to reject tag suggestions." };
    }

    await logAudit({
      module_code: "DMS",
      action: "dms_tag_suggestions_rejected",
      
      entity_name: "dms_ai_tag_suggestions",
      entity_id: documentId,
      entity_reference: String(documentId),
      new_values: { suggestion_ids: suggestionIds },
    });

    return { success: true, data: { rejectedCount: suggestionIds.length } };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to reject tag suggestions.",
    };
  }
}
