import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { scanPermissionRules } from "./data-quality/permission-rules";
import { queryParties } from "./search/entity-collectors";
import { decorateResultsWithSignals } from "./search/signal-decorators";
import { evaluateFieldSuggestionConflictFindings, evaluatePartyLicenseDmsExpiryMismatch, evaluateTrnMismatchForParty } from "./compliance-checker/cross-ai-checks";
import { detectDuplicatePartyTrn, runAllDeterministicRules } from "./duplicate-detection/deterministic-rules";

const fixture = vi.hoisted(() => ({ client: null as SupabaseClient | null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => fixture.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => fixture.client }));
vi.mock("@/lib/rbac/check", () => ({
  hasPermission: (ctx: AuthContext, code: string) => ctx.permissionCodes.includes(code),
}));

const requests: URL[] = [];
const replies = new Map<string, unknown[] | null>();
let client: SupabaseClient;

beforeEach(() => {
  requests.length = 0;
  replies.clear();
  client = createClient("https://fixture.invalid", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);
      if (init?.method !== "GET") throw new Error("Unexpected write");
      const rows = replies.get(url.pathname.split("/").pop()!);
      if (rows === null) return Response.json({ message: "read failed" }, { status: 400 });
      const all = rows ?? [];
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 1000);
      return Response.json(all.slice(offset, offset + limit), {
        headers: { "Content-Range": `*/${all.length}` },
      });
    } },
  });
  fixture.client = client;
});

it("scans all unmapped active permissions through the permission_id foreign key", async () => {
  replies.set("permissions", Array.from({ length: 501 }, (_, i) => ({ id: i + 1, permission_code: `p.${i}` })));
  const findings = await scanPermissionRules(client);
  expect(findings).toHaveLength(501);
  expect(findings.at(-1)?.entity_id).toBe(501);
  expect(requests).toHaveLength(2);
  expect(requests[0].searchParams.get("select")).toBe("id,permission_code,role_permissions!role_permissions_permission_id_fkey()");
  expect(requests[0].searchParams.get("role_permissions")).toBe("is.null");
  expect(requests[0].searchParams.get("is_active")).toBe("eq.true");
  expect(requests[1].searchParams.get("offset")).toBe("500");
});

it("rejects a failed map read without inventing unmapped permissions", async () => {
  replies.set("permissions", null);
  await expect(scanPermissionRules(client)).rejects.toThrow();
});

it("shows party codes and nullable primary type codes from the linked catalogue", async () => {
  replies.set("parties", [
    { id: 1, display_name: "Example", party_code: "P1", party_types: { type_code: "supplier" } },
    { id: 2, display_name: "Other", party_code: "P2", party_types: null },
  ]);
  const result = await queryParties({ mode: "quick_keyword", query: "e" });
  expect(result.failed).toBe(false);
  expect(result.results).toMatchObject([{ subtitle: "P1", snippet: "Type: supplier" }, { subtitle: "P2", snippet: null }]);
  expect(requests[0].searchParams.get("select")).toContain("party_code,party_types!primary_party_type_id(type_code)");
});

it("counts open severity and both candidate sides once per result only with access", async () => {
  replies.set("erp_ai_compliance_findings", [{ entity_id: 1, severity: "critical" }, { entity_id: 1, severity: "low" }]);
  replies.set("erp_ai_duplicate_candidates", [
    { entity_type_a: "party", entity_id_a: 1, entity_type_b: "company", entity_id_b: 1 },
    { entity_type_a: "company", entity_id_a: 1, entity_type_b: "company", entity_id_b: 1 },
  ]);
  const results = [{ key: "organization:1", entityId: 1, resultType: "organization", entityType: "organization", title: "Test", route: "/", relevanceScore: 1 }] as const;
  await decorateResultsWithSignals([...results], { permissionCodes: [] } as unknown as AuthContext);
  expect(requests).toHaveLength(0);
  const [record] = await decorateResultsWithSignals([...results], { permissionCodes: ["ai.compliance.view", "ai.duplicates.view"] } as AuthContext);
  expect(record.badges).toEqual({ openComplianceCount: 2, criticalComplianceCount: 1, pendingDuplicateCount: 2 });
  const compliance = requests.find(url => url.pathname.endsWith("/erp_ai_compliance_findings"))!.searchParams;
  expect(compliance.get("select")).toBe("entity_id,severity");
  expect(compliance.get("status")).toBe("eq.open");
  const duplicate = requests.find(url => url.pathname.endsWith("/erp_ai_duplicate_candidates"))!.searchParams;
  expect(duplicate.get("or")).toContain("entity_type_b.eq.company,entity_id_b.in.(1)");
  expect(duplicate.get("or")).toContain("entity_type_a.eq.company,entity_id_a.in.(1)");
});

it("compares normalized active tax numbers and preserves the TRN finding contract", async () => {
  replies.set("party_tax_registrations", [
    { party_id: 9, tax_registration_number: " abc " },
    { party_id: 6, tax_registration_number: "ABC" },
    { party_id: 6, tax_registration_number: "abc" },
  ]);
  replies.set("erp_ai_duplicate_candidates", [{ id: 12, source_document_id: 24 }]);
  expect(await detectDuplicatePartyTrn(client)).toMatchObject([{ entityIdA: 6, entityIdB: 9, valueA: "ABC", conflictField: "trn" }]);
  expect(await evaluateTrnMismatchForParty(client, { partyId: 9 })).toMatchObject([{ fieldCode: "trn", sourceDuplicateCandidateId: 12 }]);
  for (const url of requests.slice(0, 2)) {
    expect(url.searchParams.get("select")).toContain("tax_registration_number");
    expect(url.searchParams.get("archived_at")).toBe("is.null");
    expect(url.searchParams.get("is_active")).toBe("eq.true");
    expect(url.searchParams.has("trn")).toBe(false);
  }
});

it("uses the actual field target and ignores archived party licences", async () => {
  replies.set("erp_ai_field_suggestions", [{ id: 1, target_field: "expiry_date" }]);
  const result = await evaluateFieldSuggestionConflictFindings(client, { entityId: 1, entityType: "party" });
  expect(result[0].fieldCode).toBe("expiry_date");
  expect(requests[0].searchParams.get("select")).toContain("target_field");
  await evaluatePartyLicenseDmsExpiryMismatch(client, { partyId: 1 });
  expect(requests[1].searchParams.get("archived_at")).toBe("is.null");
});

it("uses supported lifecycle filters and records unavailable duplicate sources", async () => {
  replies.set("party_tax_registrations", null);
  const scan = await runAllDeterministicRules(client);
  expect(scan.failedRules).toEqual(["duplicate_party_trn"]);
  for (const request of requests) {
    const table = request.pathname.split("/").pop()!;
    if (table.startsWith("party_")) expect(request.searchParams.get("archived_at")).toBe("is.null");
    if (table === "parties") expect(request.searchParams.get("is_active")).toBe("eq.true");
    if (["branches", "owner_companies"].includes(table)) expect(request.searchParams.get("status")).toBe("eq.active");
  }
});
