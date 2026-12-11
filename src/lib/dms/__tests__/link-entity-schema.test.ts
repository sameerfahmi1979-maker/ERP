import { beforeEach, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { resolveDmsLinkEntityDisplayName } from "@/lib/dms/resolve-link-entity-display-name";
import { searchDmsLinkEntityOptionsForType } from "@/lib/dms/search-link-entity-options";
import { runDmsEntityMatchingForDocumentSystem } from "@/lib/dms/entity-matching/entity-matcher";

const mock = vi.hoisted(() => ({ admin: vi.fn(), upsert: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mock.admin }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("@/lib/dms/entity-matching/entity-match-upsert", () => ({
  upsertDmsEntityMatchCandidate: mock.upsert, createReviewQueueItemForEntityMatchCandidate: vi.fn(),
}));

// Let the real PostgREST builder encode each request. No network is used.
const requests: URL[] = [];
const rows = new Map<string, object[]>();
let failing = "";
const client = createClient("https://synthetic.invalid", "test", {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: {
    fetch: async input => {
      const url = new URL(String(input));
      requests.push(url);
      const table = url.pathname.split("/").at(-1)!;
      if (table === failing) return Response.json({ message: "private failure" }, { status: 403 });
      const records = rows.get(table) ?? [];
      return Response.json(table === "dms_documents" || url.searchParams.get("select") === "suggested_links_json"
        ? records[0] : records);
    },
  },
});

beforeEach(() => {
  vi.resetAllMocks();
  requests.length = 0;
  rows.clear();
  failing = "";
  mock.admin.mockReturnValue(client);
  mock.upsert.mockResolvedValue({ inserted: true });
});

it.each([
  ["employee_medical_insurance", "employee_medical_insurances", "policy_number", "insurance_provider",
    { insurance_provider: "Example insurer" }, "Example insurer"],
  ["employee_access_card", "employee_access_cards", "card_number", "access_type:hr_access_card_types(name_en)",
    { access_type: [{ name_en: "Site pass" }] }, "Site pass"],
  ["employee_medical_record", "employee_medical_records", "report_number", "medical_type:hr_medical_record_types(name_en)",
    { medical_type: { name_en: "Examination" } }, "Examination"],
] as const)("uses the %s child ID for both selection and display", async (type, table, number, projection, row, label) => {
  rows.set(table, [{ id: 92, reference: "Ref-92", employee: { id: 8, employee_code: "E-8", full_name_en: "Sample" } }]);
  expect(await searchDmsLinkEntityOptionsForType(client, type, "E-8", 15)).toEqual([
    { id: 92, label: "Ref-92", code: "E-8", description: "Sample" },
  ]);
  rows.set(table, [row]);
  expect(await resolveDmsLinkEntityDisplayName(client, type, 92)).toBe(label);
  const [picker, display] = requests.map(url => url.searchParams);
  expect(picker.get("select")).toContain(`reference:${number}`);
  expect(picker.get("search_employee.or")).toContain("employee_code.ilike.");
  expect(picker.get("or")).toContain("search_employee.not.is.null");
  expect(display.get("select")).toContain(projection);
  expect(display.get("id")).toBe("eq.92");
  for (const request of requests) {
    expect(request.pathname).toBe(`/rest/v1/${table}`);
    expect(request.searchParams.get("deleted_at")).toBe("is.null");
  }
  expect(mock.admin).not.toHaveBeenCalled();
});

it("never falls back to an employee with the same ID when medical access is denied", async () => {
  failing = "employee_medical_records";
  expect(await resolveDmsLinkEntityDisplayName(client, "employee_medical_record", 8)).toBeNull();
  await expect(searchDmsLinkEntityOptionsForType(client, "employee_medical_record")).rejects.toThrow("unavailable");
  expect(requests.map(url => url.pathname)).toEqual(["/rest/v1/employee_medical_records", "/rest/v1/employee_medical_records"]);
  expect(mock.admin).not.toHaveBeenCalled();
});

it("uses the registration number in the picker, filter, ordering and link label", async () => {
  rows.set("party_tax_registrations", [{ id: 11, tax_registration_number: "00123", party: { display_name: "Example" } }]);
  expect(await searchDmsLinkEntityOptionsForType(client, "party_tax_registration", "00123")).toEqual([
    { id: 11, code: "00123", label: "TRN 00123 · Example", description: "Example" },
  ]);
  expect(await resolveDmsLinkEntityDisplayName(client, "party_tax_registration", 11)).toBe("TRN 00123 · Example");
  const picker = requests[0].searchParams;
  expect(picker.get("or")).toContain("tax_registration_number.ilike.");
  expect(picker.get("order")).toBe("tax_registration_number.asc,id.asc");
  expect(picker.get("archived_at")).toBe("is.null");
  expect(requests[1].searchParams.get("id")).toBe("eq.11");
});

it("selects the licence holder instead of the issuing authority", async () => {
  rows.set("party_licenses", [{ id: 4, license_number: "L-4", party: { display_name: "Holder" } }]);
  expect((await searchDmsLinkEntityOptionsForType(client, "party_license"))[0].label).toBe("L-4 · Holder");
  expect(await resolveDmsLinkEntityDisplayName(client, "party_license", 4)).toBe("L-4 · Holder");
  for (const request of requests) {
    expect(request.searchParams.get("select")).toContain("party:parties!party_licenses_party_id_fkey(display_name)");
  }
});

function seedMatcher() {
  rows.set("dms_documents", [{ id: 1, title: null }]);
  rows.set("dms_ai_extraction_results", [{ id: 2, suggested_links_json: { branch_id: 401, employee_id: 901, party_id: 502 } }]);
  rows.set("branches", [{ id: 401, branch_name_en: "Branch A" }]);
  rows.set("employees", [{ id: 901, full_name_en: "Employee A" }]);
  rows.set("parties", [{ id: 502, legal_name_en: "Party A" }]);
}

it("loads active suggestions by exact ID beyond the previous first-page caps", async () => {
  seedMatcher();
  const result = await runDmsEntityMatchingForDocumentSystem(1, 2, { createQueueItems: false });
  expect(result.errors).toEqual([]);
  expect(result.targetsMatched).toEqual(["branch", "party", "employee"]);
  expect(mock.upsert.mock.calls.map(([candidate]) => candidate.targetDisplayName)).toEqual(["Branch A", "Party A", "Employee A"]);
  const params = (name: string) => requests.find(url => url.pathname.endsWith("/" + name))!.searchParams;
  for (const name of ["branches", "owner_companies", "parties"]) {
    expect(params(name).has("deleted_at")).toBe(false);
    expect(params(name).get(name === "parties" ? "is_active" : "status")).toBe(name === "parties" ? "eq.true" : "eq.active");
  }
  expect(params("branches").get("id")).toBe("eq.401");
  expect(params("branches").get("select")).toContain("branch_name_en");
  expect(params("employees").get("id")).toBe("eq.901");
  expect(params("employees").get("select")).toContain("full_name_en");
  expect(params("employees").get("employee_status")).toBe("eq.active");
  expect(params("employees").get("deleted_at")).toBe("is.null");
});

it("does not send malformed extraction IDs to privileged candidate queries", async () => {
  seedMatcher();
  rows.set("dms_ai_extraction_results", [{
    id: 2, suggested_links_json: { branch_id: "401", employee_id: -1, party_id: 1.5 },
  }]);
  const result = await runDmsEntityMatchingForDocumentSystem(1, 2, { targetTypes: ["branch", "employee", "party"] });
  expect(result.errors).toEqual([]);
  expect(requests).toHaveLength(3);
  expect(mock.upsert).not.toHaveBeenCalled();
});

it("reports a failed candidate lookup without writing a partial match set", async () => {
  seedMatcher();
  failing = "employees";
  const result = await runDmsEntityMatchingForDocumentSystem(1, 2);
  expect(result.errors).toEqual(["Matcher error: Error: The suggested employee could not be loaded."]);
  expect(mock.upsert).not.toHaveBeenCalled();
});
