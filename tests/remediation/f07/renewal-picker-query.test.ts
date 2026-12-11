import { createClient } from "@supabase/supabase-js";
import { beforeEach, expect, it, vi } from "vitest";
import { withDocumentReadPolicy } from "@/lib/supabase/document-read-policy";
import { searchDmsDocumentsForRenewalReplacement } from "@/server/actions/dms/renewals";

const state = vi.hoisted(() => ({ createClient: vi.fn(), allowed: true }));
vi.mock("@/lib/supabase/server", () => ({ createClient: state.createClient }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({ isAccountActive: true, profile: { id: 7 } }),
  hasPermission: (_: unknown, permission: string) => state.allowed && permission === "dms.renewals.manage",
}));
vi.mock("@/server/actions/audit", () => ({ logAudit: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const evidence = { original_document_id: 11, original_version_id: 77, review_digest: "a".repeat(64) };
const candidate = { ...evidence, current_version_id: 91, id: 22, document_no: "DMS-TEST-22", title: "Synthetic replacement", expiry_date: "2028-02-29", status: "active" };
const page = { rows: [candidate], nextBefore: null };

function setup(response: unknown = page, status = 200) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(response, { status }));
  const client = createClient("https://erp-test.invalid", "synthetic-key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch },
  });
  state.createClient.mockResolvedValue(withDocumentReadPolicy(client));
  return fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.allowed = true;
});

it("uses the checked renewal request and sends search text and a keyset cursor as typed RPC arguments", async () => {
  const fetch = setup();
  expect(await searchDmsDocumentsForRenewalReplacement(8, "  Prior %_ issue  ", 77)).toEqual({ success: true, data: page });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [[url, init]] = fetch.mock.calls;
  expect(new URL(url instanceof Request ? url.url : url).pathname).toBe("/rest/v1/rpc/fa08_renewal_replacement_page");
  expect(init?.method).toBe("POST");
  expect(JSON.parse(String(init?.body))).toEqual({ p_request: 8, p_query: "Prior %_ issue", p_before: 77, p_limit: 25 });
});

it("retains the reviewed version from a scoped picker response", async () => {
  const scopedPage = { rows: [{ ...candidate, current_version_id: 91 }], nextBefore: null };
  setup(scopedPage);
  expect(await searchDmsDocumentsForRenewalReplacement(8)).toEqual({ success: true, data: scopedPage });
});

it.each([undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "91"])("rejects an invalid returned version %s", async version => {
  setup({ rows: [{ ...candidate, current_version_id: version }], nextBefore: null });
  expect(await searchDmsDocumentsForRenewalReplacement(8)).toEqual({ success: false, error: "Could not load replacement documents." });
});

it.each([
  [{ code: "42501", message: "PRIVATE_SQL_DETAIL" }, 403],
  [{ rows: [{ ...candidate, owner: "PRIVATE_SQL_DETAIL" }], nextBefore: null }, 200],
])("returns a safe load error on denied or unexpected data", async (payload, status) => {
  setup(payload, status);
  expect(await searchDmsDocumentsForRenewalReplacement(8)).toEqual({ success: false, error: "Could not load replacement documents." });
});

it("rejects invalid request data before reads and requires renewal permission", async () => {
  const fetch = setup();
  expect((await searchDmsDocumentsForRenewalReplacement(8, "", -1)).success).toBe(false);
  state.allowed = false;
  expect(await searchDmsDocumentsForRenewalReplacement(8)).toEqual({ success: false, error: "Permission denied" });
  expect(fetch).not.toHaveBeenCalled();
});
