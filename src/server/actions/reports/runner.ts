"use server";

/**
 * Global ERP Report Center — Runner Server Actions
 * Phase: REPORT.2 — Global Report Engine + Registry + Security Foundation
 *
 * Server actions wrapping the report runner library.
 * Never returns raw sensitive values to the client.
 */

import { z } from "zod";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { logAudit } from "@/server/actions/audit";
import { createAdminClient } from "@/lib/supabase/admin";
import { readActiveReportRegistryEntry, REPORT_CONFIGURATION_LOAD_ERROR } from "@/server/reads/report-registry-entry";
import { runReport, createReportRunLog } from "@/lib/report-center/report-runner";
import { resolveReportBranding } from "@/lib/report-center/branding-resolver";
import { reportAuthorityIdentity } from "@/lib/report-center/result-identity";
import { reportArtifactProof } from "@/lib/email/report-release";
import { screenPageSchema } from "@/lib/report-center/analytical-screen-page";

import type {
  ReportRunRequest,
  ReportRunResult,
  ResolvedReportTemplate,
} from "@/lib/report-center/types";

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
};

// ─────────────────────────────────────────────────────────────────────────────
// Schemas
// ─────────────────────────────────────────────────────────────────────────────

const runReportSchema = z.object({
  reportCode: z.string().min(1).max(100),
  outputFormat: z.enum(["screen", "pdf", "excel", "csv", "print", "email"]),
  filters: z.record(z.string(), z.unknown()).optional(),
  templateId: z.number().int().positive().optional(),
  ownerCompanyIds: z.array(z.number().int().positive()).optional(),
  screenPage: screenPageSchema.optional(),
  emailAttachmentFormat: z.enum(["pdf", "excel", "csv"]).optional(),
});

const resolveTemplateSchema = z.object({
  reportCode: z.string().min(1).max(100),
  ownerCompanyIds: z.array(z.number().int().positive()).optional(),
  templateId: z.number().int().positive().optional(),
  isLetterType: z.boolean().optional(),
});

const createRunLogSchema = z.object({
  reportCode: z.string().min(1).max(100),
  outputFormat: z.enum(["screen", "pdf", "excel", "csv", "print", "email"]),
  filters: z.record(z.string(), z.unknown()).optional(),
  templateId: z.number().int().positive().optional(),
  ownerCompanyIds: z.array(z.number().int().positive()).optional(),
  sensitiveProfile: z
    .enum(["normal", "payroll", "medical", "disciplinary", "recruitment", "dms_confidential", "mixed_sensitive"])
    .optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// runReportAction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run a report via the global engine.
 * Returns structured data (screen output) or metadata for PDF/email/print jobs.
 * Never returns raw sensitive values that have been redacted.
 */
export async function runReportAction(
  input: z.infer<typeof runReportSchema>
): Promise<ActionResult<ReportRunResult>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "reports.run")) {
      return { success: false, error: "You do not have permission to run reports." };
    }
    if (!ctx.profile?.id) {
      return { success: false, error: "Authenticated user profile not found." };
    }

    const parsed = runReportSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      };
    }

    const request: ReportRunRequest = {
      ...parsed.data,
      requestedByUserId: ctx.profile.id,
    };

    const result = await runReport(request, ctx, {refreshInteractiveActor: getAuthContext});

    if (result.success && parsed.data.emailAttachmentFormat) {
      const format = parsed.data.emailAttachmentFormat;
      if (request.outputFormat !== "email" || !result.runId || !result.data)
        return {success: false, error: "Email report preparation was not authorized."};
      const registry = await readActiveReportRegistryEntry(request.reportCode);
      if (registry.state !== "found" || !registry.entry.default_output_formats.includes(format) ||
          registry.entry.sensitive_profile !== "normal")
        return {success: false, error: "This report requires a separate controlled delivery route."};
      const {generateServerAttachmentByType} = await import("@/lib/export/server-attachment");
      const {resolveTemplateForExport} = await import("@/lib/report-center/template-export");
      const branding = result.resolvedTemplateId ? await resolveTemplateForExport({
        templateId: result.resolvedTemplateId, reportCode: request.reportCode, principalId: ctx.profile.id,
      }) : undefined;
      if (result.resolvedTemplateId && !branding) return {success:false, error:"Report branding unavailable."};
      const attachment = await generateServerAttachmentByType(format, {
        title: registry.entry.report_name_en, filename: request.reportCode,
        orientation: registry.entry.default_orientation, branding: branding ?? undefined,
        columns: result.data.columns.map(key => ({key, header: key.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase())})),
        data: result.data.rows,
      });
      const current = await getAuthContext();
      if (reportAuthorityIdentity(current) !== reportAuthorityIdentity(ctx) || !hasPermission(current,"reports.email") || !hasPermission(current,"reports.export"))
        return {success:false, error:"Report email access changed."};
      result.emailArtifact = {attachment, proof: reportArtifactProof(ctx.profile.id, result.runId, request.reportCode, result, attachment)};
    }

    if (result.success && !parsed.data.screenPage?.receipt) {
      await logAudit({
        module_code: "REPORTS",
        entity_name: "erp_report_runs",
        entity_id: result.runId ?? null,
        entity_reference: `${parsed.data.reportCode}/${parsed.data.outputFormat}`,
        action: "run",
        new_values: {
          report_code: parsed.data.reportCode,
          output_format: parsed.data.outputFormat,
          row_count: result.rowCount,
          was_redacted: result.redactionSummary?.wasRedacted ?? false,
        },
      });
    }

    return { success: result.success, data: result, error: result.error };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// resolveReportTemplateForContextAction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve the appropriate branding profile and template for a report context.
 * Called before rendering PDF/print output.
 */
export async function resolveReportTemplateForContextAction(
  input: z.infer<typeof resolveTemplateSchema>
): Promise<
  ActionResult<{
    resolvedTemplate: ResolvedReportTemplate | null;
    requiresManualTemplateSelection: boolean;
    isFallback: boolean;
  }>
> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "reports.view") && !hasPermission(ctx, "reports.manage")) {
      return { success: false, error: "You do not have permission to view reports." };
    }

    const parsed = resolveTemplateSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      };
    }

    // Load registry entry for this report
    const registry = await readActiveReportRegistryEntry(parsed.data.reportCode);
    if (registry.state === "failed") return { success: false, error: REPORT_CONFIGURATION_LOAD_ERROR };
    if (registry.state === "missing") {
      return { success: false, error: `Report '${parsed.data.reportCode}' not found.` };
    }

    const result = await resolveReportBranding({
      templateId: parsed.data.templateId,
      ownerCompanyIds: parsed.data.ownerCompanyIds ?? [],
      registryEntry: registry.entry,
      isLetterType: parsed.data.isLetterType,
    }, ctx);

    return {
      success: true,
      data: {
        resolvedTemplate: result.resolvedTemplate,
        requiresManualTemplateSelection: result.requiresManualTemplateSelection,
        isFallback: result.isFallback,
      },
    };
  } catch {
    return { success: false, error: "Report branding is unavailable or not authorized. Reload and try again." };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// createReportRunLogAction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create a report run log entry manually.
 * Used by output adapters (PDF, Excel) that handle their own data fetching.
 */
export async function createReportRunLogAction(
  input: z.infer<typeof createRunLogSchema>
): Promise<ActionResult<{ runId: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "reports.run")) {
      return { success: false, error: "You do not have permission to run reports." };
    }
    if (!ctx.profile?.id) {
      return { success: false, error: "Authenticated user profile not found." };
    }

    const parsed = createRunLogSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      };
    }

    const db = createAdminClient();
    const { data: regRow } = await db
      .from("erp_report_registry")
      .select("id, sensitive_profile")
      .eq("report_code", parsed.data.reportCode)
      .maybeSingle();

    const { runId, error } = await createReportRunLog({
      reportCode: parsed.data.reportCode,
      reportId: (regRow as { id?: number } | null)?.id ?? null,
      runByUserId: ctx.profile.id,
      outputFormat: parsed.data.outputFormat,
      filtersJson: parsed.data.filters ?? {},
      selectedTemplateId: parsed.data.templateId ?? null,
      resolvedBrandingProfileId: null,
      ownerCompanyIds: parsed.data.ownerCompanyIds ?? [],
      wasMultiCompany: (parsed.data.ownerCompanyIds?.length ?? 0) > 1,
      templateSelectedManually: !!parsed.data.templateId,
      sensitiveProfile:
        parsed.data.sensitiveProfile ??
        (regRow as { sensitive_profile?: string } | null)?.sensitive_profile ??
        "normal",
      sensitiveDataIncluded: false,
    });

    if (error || runId === null) {
      return { success: false, error: error ?? "Failed to create run log." };
    }

    return { success: true, data: { runId } };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
