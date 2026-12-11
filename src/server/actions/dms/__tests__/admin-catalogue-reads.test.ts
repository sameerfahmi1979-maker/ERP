import { beforeEach, expect, it, vi } from "vitest";
import { createClient as createSdk } from "@supabase/supabase-js";
import { getDmsAdminOverviewStats } from "@/server/actions/dms/overview";
import { activateDmsCategory, deleteDmsCategory, getDmsCategories } from "@/server/actions/dms/categories";
import { activateDmsDocumentType, deleteDmsDocumentType, getDmsDocumentTypeChoices, getDmsDocumentTypes } from "@/server/actions/dms/document-types";
import { activateDmsMetadataDefinition, deleteDmsMetadataDefinition, getDmsMetadataDefinitions } from "@/server/actions/dms/metadata-definitions";
import { activateDmsRetentionPolicy, deleteDmsRetentionPolicy, getDmsRetentionPolicies } from "@/server/actions/dms/retention-policies";
import { adminListApprovalWorkflows } from "@/server/actions/dms/document-approvals";
import { bulkRenameDocumentsToStandardFileNames, previewDmsStandardFileName } from "@/server/actions/dms/standard-file-name";
import { adminBackfillMissingOcrText, getDmsOcrBackfillQueueSummary, getDmsIntelligenceAdminStats } from "@/server/actions/dms/intelligence-admin";
import { deleteDmsTag, getDmsTags } from "@/server/actions/dms/tags";
import { getDmsNotificationRecipientOptions } from "@/server/actions/dms/notification-settings";

type Transport = (url: URL, init: RequestInit, client: "caller" | "admin") => Promise<Response>;
const state = vi.hoisted(() => ({ transport: null as Transport | null, permissions: ["dms.admin"], scoped: false, roleCodes: [] as string[] }));
vi.mock("@/lib/rbac/check", async () => ({
  ...await vi.importActual("@/lib/rbac/scope"),
  getAuthContext: async () => ({
    profile: { id: 7, must_change_password: false }, isAccountActive: true,
    roleCodes: state.roleCodes, permissionCodes: state.permissions, globalPermissionCodes: state.scoped ? [] : state.permissions,
  }),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => client("caller") }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => client("admin") }));

function client(scope: "caller" | "admin") {
  return createSdk("https://dms-admin-fixture.invalid", "fixture-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.origin !== "https://dms-admin-fixture.invalid" || !state.transport) {
        throw Error("Unexpected transport");
      }
      return state.transport(url, init, scope);
    } },
  });
}

function result(rows: unknown[], count: number, offset = 0, head = false) {
  return new Response(head ? null : JSON.stringify(rows), {
    headers: {
      "content-type": "application/json",
      "content-range": rows.length ? `${offset}-${offset + rows.length - 1}/${count}` : `*/${count}`,
    },
  });
}

const unavailable = () => Response.json({ code: "XX000", message: "Fixture unavailable" }, { status: 500 });

beforeEach(() => {
  state.transport = null;
  state.permissions = ["dms.admin"];
  state.scoped = false;
  state.roleCodes = [];
});

it("blocks scoped or label-only admin access before global reads and bulk operations", async () => {
  state.scoped = true;
  state.roleCodes = ["system_admin"];
  const read = vi.fn(async () => result([], 0));
  state.transport = read;
  for (const response of await Promise.all([
    getDmsIntelligenceAdminStats(), getDmsOcrBackfillQueueSummary(),
    adminBackfillMissingOcrText({ mode: "dry_run" }), bulkRenameDocumentsToStandardFileNames({ dryRun: true }),
  ])) expect(response.success).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it("distinguishes an unavailable OCR queue count from a confirmed zero", async () => {
  state.transport = async url => url.searchParams.get("job_status") === "eq.failed"
    ? unavailable() : result([], 0, 0, true);
  expect(await getDmsOcrBackfillQueueSummary()).toMatchObject({ success: false });
  state.transport = async () => result([], 0, 0, true);
  expect(await getDmsOcrBackfillQueueSummary()).toMatchObject({ success: true, data: { failed: 0 } });
});

it("keeps overview count failure distinct from a verified zero", async () => {
  state.transport = async (url, init, scope) => {
    expect(scope).toBe("caller");
    expect(init.method).toBe("HEAD");
    return url.pathname.endsWith("dms_metadata_definitions") ? unavailable() : result([], 0, 0, true);
  };
  const read = await getDmsAdminOverviewStats();
  expect(read).toMatchObject({ success: true, data: { metadata_definitions_total: null, tags_total: 0 } });
});

it("leaves a missing intelligence count and its dependent total unavailable", async () => {
  state.transport = async (url, init, scope) => {
    expect(scope).toBe("admin");
    expect(init.method).toBe("HEAD");
    return url.pathname.endsWith("dms_document_content") ? unavailable() : result([], 9, 0, true);
  };
  const read = await getDmsIntelligenceAdminStats();
  expect(read).toMatchObject({ success: true, data: {
    totalDocuments: 9, documentsWithExtractedText: null, documentsMissingExtractedText: null,
  } });
});

it.each([
  ["dms_document_categories", getDmsCategories],
  ["dms_document_types", getDmsDocumentTypes],
  ["dms_metadata_definitions", getDmsMetadataDefinitions],
  ["dms_retention_policies", getDmsRetentionPolicies],
  ["dms_document_workflows", adminListApprovalWorkflows],
] as const)("reads every authorized %s row across transport pages", async (table, read) => {
  const pages: number[] = [];
  state.transport = async (url, init, scope) => {
    expect(scope).toBe("caller");
    expect(url.pathname.endsWith(`/${table}`)).toBe(true);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const length = Math.min(Number(url.searchParams.get("limit") ?? 1000), 1101 - offset);
    if (url.searchParams.has("limit")) {
      expect(new Headers(init.headers).get("prefer")).toContain("count=exact");
      expect(url.searchParams.get("order")).toMatch(/(?:^|,)id\.asc$/);
    }
    pages.push(length);
    return result(Array.from({ length }, (_, i) => ({ id: offset + i + 1, steps: [], doc_types: [] })), 1101, offset);
  };
  const resultPage = await read();
  expect(resultPage.success).toBe(true);
  expect(resultPage.data?.map(row => row.id)).toEqual(Array.from({ length: 1101 }, (_, i) => i + 1));
  expect(pages).toEqual([500, 500, 101]);
});

it("rejects an incomplete catalogue instead of accepting a partial first page", async () => {
  state.transport = async () => result([{ id: 1 }], 1101);
  expect(await getDmsCategories()).toMatchObject({ success: false });
});

it.each(["in use", "read error", "missing count"])("blocks tag deletion when usage is %s", async scenario => {
  const requests: string[] = [];
  state.transport = async (url, init, scope) => {
    requests.push([scope, init.method, url.pathname.split("/").at(-1), url.searchParams.get("select"), url.searchParams.get("tag_id")].join(" "));
    if (url.pathname.endsWith("/dms_tags")) return Response.json({ tag_name: "Fixture", is_system: false });
    if (scenario === "read error") return new Response(null, { status: 403 });
    return scenario === "missing count" ? new Response(null) : result([], 1, 0, true);
  };
  const outcome = await deleteDmsTag(17);
  expect(outcome).toMatchObject({ success: false, error: expect.stringMatching(scenario === "in use" ? /in use/i : /verify|verified/i) });
  expect(requests).toEqual(["caller GET dms_tags tag_name,is_system ", "caller HEAD dms_document_tags tag_id eq.17"]);
});

it("loads 201 tags through three concurrent guarded count requests", async () => {
  let active = 0;
  let peak = 0;
  const lengths: number[] = [];
  state.transport = async url => {
    if (url.pathname.endsWith("/dms_tags")) {
      return result(Array.from({ length: 201 }, (_, index) => ({ id: index + 1 })), 201);
    }
    expect(url.pathname.endsWith("/dms_catalogue_tag_counts")).toBe(true);
    const ids = (url.searchParams.get("tag_ids") ?? "").replace(/[{}]/g, "").split(",").map(Number);
    lengths.push(ids.length);
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
    return result([{ tag_id: ids[0], document_count: 2 }], 1);
  };
  const response = await getDmsTags();
  expect(response.success).toBe(true);
  expect(response.data?.filter(row => row.document_count === 2).map(row => row.id)).toEqual([1, 101, 201]);
  expect(lengths.sort((left, right) => left - right)).toEqual([1, 100, 100]);
  expect(peak).toBe(3);
});

it("returns an explicit failure when recipient choices cannot be read", async () => {
  state.transport = async url => url.pathname.endsWith("/roles")
    ? result([{ role_code: "reviewer", role_name: "Reviewer" }], 1)
    : unavailable();
  expect(await getDmsNotificationRecipientOptions()).toMatchObject({ success: false });
});

it("requires the original document-view gate for the new creation choices read", async () => {
  const read = vi.fn(async () => result([], 0));
  state.transport = read;
  state.permissions = ["dms.documents.upload"];
  expect(await getDmsDocumentTypeChoices(true)).toEqual({ success: false, error: "Permission denied" });
  expect(read).not.toHaveBeenCalled();
});

it("returns narrow counted active choices through the ordinary scoped client", async () => {
  state.permissions = ["dms.documents.view"];
  const row = { id: 6, type_code: "QA", name_en: "Synthetic type", is_active: true };
  state.transport = async (url, init, scope) => {
    expect(scope).toBe("caller");
    expect(url.pathname.endsWith("/dms_document_types")).toBe(true);
    expect(url.searchParams.get("is_active")).toBe("eq.true");
    expect(url.searchParams.get("deleted_at")).toBe("is.null");
    expect(url.searchParams.get("select")).toBe("id,type_code,name_en,is_active");
    expect(new Headers(init.headers).get("prefer")).toContain("count=exact");
    return result([row], 1);
  };
  expect(await getDmsDocumentTypeChoices(true)).toEqual({ success: true, data: [row] });
});

it.each([
  [activateDmsCategory, deleteDmsCategory],
  [activateDmsDocumentType, deleteDmsDocumentType],
  [activateDmsMetadataDefinition, deleteDmsMetadataDefinition],
  [activateDmsRetentionPolicy, deleteDmsRetentionPolicy],
])("rejects scoped catalog writes and stops deletion on unavailable usage", async (activate, remove) => {
  state.permissions = ["dms.admin", "dms.documents.manage_types"];
  state.scoped = true;
  const methods: string[] = [];
  state.transport = async (_url, init) => {
    methods.push(init.method ?? "GET");
    return init.method === "HEAD" ? unavailable() : Response.json({ id: 3, is_system: false });
  };
  expect(await activate(3)).toMatchObject({ success: false, error: "Permission denied" });
  expect((await remove(3)).success).toBe(false);
  expect(methods).toEqual([]);
  state.scoped = false;
  expect(await remove(3)).toMatchObject({ success: false, error: expect.stringContaining("verify catalog usage") });
  expect(methods).toEqual(["GET", "HEAD"]);
});

it.each([
  ["employee_identity_document", "employee_identity_documents"],
  ["employee_access_card", "employee_access_cards"],
  ["employee_training_certificate", "employee_training_certificates"],
  ["employee_medical_record", "employee_medical_records"],
  ["employee_medical_insurance", "employee_medical_insurances"],
  ["employee_dependent", "employee_dependents"],
  ["party_license", "party_licenses"],
  ["party_tax_registration", "party_tax_registrations"],
  ["party", "parties"],
  ["fleet_asset", "rpc/t05_search_fleet_assets"],
])("resolves %s filename ownership through the visible relationship", async (entityType, table) => {
  const reads: URL[] = [];
  state.transport = async (url, init, client) => {
    reads.push(url);
    expect(client).toBe("caller");
    if (entityType === "fleet_asset") {
      expect(JSON.parse(String(init.body))).toEqual({ p_asset: 42, p_limit: 1 });
      return Response.json([{ plate: "Synthetic" }]);
    }
    if (entityType === "employee_dependent") return Response.json([{ dependent_name_en: "Synthetic" }]);
    if (entityType.startsWith("party")) {
      const party = { display_name: "Synthetic" };
      return Response.json([entityType === "party" ? party : { party }]);
    }
    return Response.json([{ employee: { full_name_en: "Synthetic" } }]);
  };
  const preview = await previewDmsStandardFileName({
    typeCode: "QA", originalFilename: "sample.pdf", links: [{ entityType, entityId: 42 }],
  });
  expect(preview.data?.fileName).toMatch(/synthetic/i);
  expect(reads.map(url => url.pathname)).toEqual(["/rest/v1/" + table]);
  const query = reads[0].searchParams;
  if (entityType === "fleet_asset") return;
  expect(query.get("id")).toBe("eq.42");
  if (entityType.startsWith("party")) {
    expect(query.has("deleted_at")).toBe(false);
    expect(query.get("is_active")).toBe("eq.true");
    if (entityType !== "party") expect(query.get("select")).toContain("party:parties!party_id");
  } else {
    expect(query.get("deleted_at")).toBe("is.null");
    if (entityType !== "employee_dependent") expect(query.get("select")).toContain("employee:employees!employee_id");
  }
});

it("never guesses an employee from an inaccessible child ID", async () => {
  const paths: string[] = [];
  state.transport = async url => {
    paths.push(url.pathname);
    return Response.json([{ employee: null }]);
  };
  const result = await previewDmsStandardFileName({
    typeCode: "QA", originalFilename: "sample.pdf", links: [{ entityType: "employee_identity_document", entityId: 42 }],
  });
  expect(result.success).toBe(true);
  expect(paths).toEqual(["/rest/v1/employee_identity_documents"]);
});
