import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildClassificationCandidates } from "@/lib/dms/ai/classification-candidate-builder";
import { runDeterministicValidationForDocument } from "@/lib/dms/validation/validation-engine";

const { adminClient, upsertFinding } = vi.hoisted(() => ({
  adminClient: vi.fn(),
  upsertFinding: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: adminClient }));
vi.mock("@/lib/dms/validation/validation-upsert", () => ({
  upsertDmsValidationFinding: upsertFinding,
  createReviewQueueItemForValidationFinding: vi.fn(),
}));

type Row = Record<string, unknown>;

function mockCatalog(failedTable?: string) {
  const types = Array.from({ length: 117 }, (_, index) => ({
    id: index + 1,
    type_code: index === 116 ? "TRAINING_AWARD" : `TYPE_${index + 1}`,
    name_en: index === 116 ? "Training Award" : `Sample type ${index + 1}`,
  }));
  const definitions = Array.from({ length: 636 }, (_, index) => ({
    id: index + 1,
    document_type_id: index < 615 ? 1 : 117,
    field_code: `field_${index + 1}`,
    field_label_en: index === 635 ? "Qualification reference" : "Other field",
    is_ai_extractable: true,
    is_required: index === 635,
  }));
  return {
    from: (table: string) => {
      let tableRows = table === "dms_document_types" ? types : definitions;
      const query = {
        select: vi.fn(() => query),
        eq: vi.fn(() => query),
        is: vi.fn(() => query),
        order: vi.fn(() => query),
        in: vi.fn((_column: string, ids: number[]) => {
          tableRows = definitions.filter(row => ids.includes(row.document_type_id));
          return query;
        }),
        range: async (from: number, to: number) => failedTable === table
          ? { data: null, count: null, error: { message: "Unavailable" } }
          : { data: tableRows.slice(from, to + 1), count: tableRows.length, error: null },
      };
      return query;
    },
  } as unknown as SupabaseClient;
}

describe("complete AI classification catalog", () => {
  it("keeps the exact temporary permit type in the first prompt despite competing types", async () => {
    const competing = Array.from({ length: 8 }, (_, index) => ({
      id: index + 1,
      type_code: `GENERIC_${index + 1}`,
      name_en: "Temporary Electronic Work Permit",
    }));
    const exact = { id: 122, type_code: "TEMPORARY_WORK_PERMIT", name_en: "Temporary Electronic Work Permit" };
    const original = "TEMPORARY ELECTRONIC WORK PERMIT\nEstablishment Name\nCard Number\nCard Issuance Date\nCard Expiry Date";
    const result = await buildClassificationCandidates(mockCatalog(), original, "file.pdf", {
      types: [...competing, exact],
      definitionsByType: new Map(),
    });
    expect(result.packets[0].typeCode).toBe("TEMPORARY_WORK_PERMIT");
  });

  it("ranks a type after the old cap and loads its exact definitions", async () => {
    const result = await buildClassificationCandidates(mockCatalog(), "Training Award qualification reference");
    expect(result.packets[0]).toMatchObject({
      documentTypeId: 117,
      metadataFieldCount: 21,
      requiredFieldCount: 1,
    });
  });

  it.each(["dms_document_types", "dms_metadata_definitions"])(
    "refuses classification when %s cannot be read completely",
    async table => {
      await expect(buildClassificationCandidates(mockCatalog(table), "Training Award")).rejects.toThrow();
    }
  );
});

function mockValidation(values: Row[], failedTable?: string) {
  return {
    from: (table: string) => {
      const results: Record<string, Row[]> = {
        dms_documents: [{ id: 2, document_type_id: 117, owning_company_id: 1 }],
        dms_metadata_definitions: [{ id: 636, field_code: "qualification_reference", field_label_en: "Qualification Reference", is_required: true }],
        dms_document_metadata_values: values,
      };
      const rows = results[table] ?? [];
      const query = {
        select: (columns: string) => {
          if (table === "dms_metadata_definitions") {
            expect(columns.split(",").map(column => column.trim())).toContain("field_label_en");
          }
          return query;
        },
        eq: () => query,
        is: () => query,
        order: () => query,
        limit: () => query,
        single: async () => ({ data: rows[0] ?? null, error: null }),
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        range: async () => failedTable === table
          ? { data: null, count: null, error: { message: "Unavailable" } }
          : { data: rows, count: rows.length, error: null },
      };
      return query;
    },
  };
}

describe("deterministic required metadata checks", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    upsertFinding.mockResolvedValue({ inserted: true, findingId: 1 });
  });

  it.each([{}, { value_text: " " }, { value_json: [] }])("reports a blank field using its registered label", async value => {
    adminClient.mockReturnValue(mockValidation([{ definition_id: 636, ...value }]));
    const result = await runDeterministicValidationForDocument(2, null, { createQueueItems: false });
    expect(result.errors).toEqual([]);
    expect(upsertFinding).toHaveBeenCalledWith(expect.objectContaining({
      fieldCode: "qualification_reference",
      reasonMessage: expect.stringContaining("Qualification Reference"),
    }));
  });

  it.each([{ value_number: 0 }, { value_boolean: false }, { value_json: ["assessment"] }])(
    "accepts a saved typed value",
    async value => {
      adminClient.mockReturnValue(mockValidation([{ definition_id: 636, ...value }]));
      const result = await runDeterministicValidationForDocument(2, null, { createQueueItems: false });
      expect(result.errors).toEqual([]);
      expect(upsertFinding).not.toHaveBeenCalled();
    }
  );

  it.each(["dms_metadata_definitions", "dms_document_metadata_values"])(
    "returns a validation error when %s fails",
    async table => {
      adminClient.mockReturnValue(mockValidation([], table));
      const result = await runDeterministicValidationForDocument(2, null, { createQueueItems: false });
      expect(result.errors).not.toHaveLength(0);
      expect(upsertFinding).not.toHaveBeenCalled();
    }
  );
});
