import { beforeEach, expect, it, vi } from "vitest";
import { createClient as makeClient } from "@supabase/supabase-js";
import { getDmsNewDocumentDefaults } from "@/server/actions/dms/documents";
import { getAiIntakeSession } from "@/server/actions/dms/ai-intake";

const s = vi.hoisted(() => ({ requests: [] as URL[], error: "", permissions: [] as string[] }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock("@/lib/rbac/check", async () => ({
  ...await import("@/lib/rbac/scope"),
  getAuthContext: async () => ({
    profile: { id: 1, must_change_password: false }, isAccountActive: true,
    roleCodes: [], permissionCodes: s.permissions,
  }),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => makeClient("https://fixture.invalid", "fixture", {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: async input => {
    const url = new URL(String(input));
    s.requests.push(url);
    const table = url.pathname.split("/").at(-1);
    if (table === s.error) return Response.json({ message: "PRIVATE_FAILURE" }, { status: 400 });
    const count = table === "dms_document_types" ? 501 : 0;
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const rows = Array.from({ length: Math.min(count - offset, 500) }, (_, i) => ({ id: offset + i + 1 }));
    return Response.json(rows, { headers: { "Content-Range": rows.length
      ? [offset, offset + rows.length - 1].join("-") + "/" + count : "*/0" } });
  } },
}) }));
beforeEach(() => { s.requests = []; s.error = ""; s.permissions = ["dms.documents.view"]; });

it("paginates active creation choices with stable ordering and permits verified empty categories", async () => {
  const result = await getDmsNewDocumentDefaults();
  expect(result.data?.categories).toEqual([]);
  expect(result.data?.documentTypes).toHaveLength(501);
  expect(s.requests).toHaveLength(3);
  for (const url of s.requests) {
    expect(url.searchParams.get("order")).toBe("sort_order.asc,id.asc");
    expect(url.searchParams.get("deleted_at")).toBe("is.null");
    expect(url.searchParams.get("is_active")).toBe("eq.true");
  }
});

it.each(["dms_document_types", "dms_document_categories"])("rejects partial defaults when %s fails", async table => {
  s.error = table;
  const result = await getDmsNewDocumentDefaults();
  expect(result.success).toBe(false);
  expect(result.data).toBeUndefined();
  expect(result.error).not.toContain("PRIVATE_FAILURE");
});

it("distinguishes a protected zero-row session from a backend failure", async () => {
  expect(await getAiIntakeSession("SYN")).toMatchObject({ success: false, readFailure: "missing" });
  s.error = "dms_upload_sessions";
  const result = await getAiIntakeSession("SYN");
  expect(result).toMatchObject({ success: false, readFailure: "unavailable" });
  expect(result.error).not.toContain("PRIVATE_FAILURE");
});
it("refuses unauthorized reads before requesting either source", async () => {
  s.permissions = [];
  expect(await getAiIntakeSession("SYN")).toMatchObject({ success: false, readFailure: "denied" });
  expect(await getDmsNewDocumentDefaults()).toMatchObject({ success: false, error: "Permission denied" });
  expect(s.requests).toHaveLength(0);
});
