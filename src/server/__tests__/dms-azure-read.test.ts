import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { readAzurePage } from "../dms-azure-read";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
const endpoint = "https://fixture.cognitiveservices.azure.com";
const ticket = "a1448160-59e3-4dff-991c-3673071c2519";
const result = "4f6e10e6-9aef-43ff-ac73-c0cd741a5029";
const scope = { operationId: "b4c0fb72-6e60-4c68-ab6f-68cdf9f11608", fence: 1,
  companyId: 1, branchId: 1, sourceSha256: "a".repeat(64), stage: "ai_fill" as const };
const signal = new AbortController().signal;
let png: Buffer;
const fetchMock = vi.fn();
const submit = { state: "submit", ticket };
const poll = { state: "poll", ticket, result };
const okay = { state: "confirmed" };
function responses(...states: object[]) {
  for (const data of states) rpc.mockReturnValueOnce({ abortSignal: () => ({ retry: () => ({ data }) }) });
}
const post = (host = endpoint) => new Response(null, { status: 202, headers: {
  "operation-location": host + "/documentintelligence/documentModels/prebuilt-read/analyzeResults/" + result + "?api-version=2024-11-30",
  "retry-after": "0",
} });
const sample = () => ({ status: "succeeded", analyzeResult: {
  modelId: "prebuilt-read", apiVersion: "2024-11-30", stringIndexType: "utf16CodeUnit", content: "نص Test",
  pages: [{ pageNumber: 1, angle: 0, unit: "pixel", width: 100, height: 60,
    lines: [{ content: "نص Test", polygon: [1,1,99,1,99,30,1,30], spans: [{ offset: 0, length: 7 }] }],
    words: [
      { content: "نص", polygon: [50,1,99,1,99,30,50,30], confidence: 0.98, span: { offset: 0, length: 2 } },
      { content: "Test", polygon: [1,1,49,1,49,30,1,30], confidence: 0.98, span: { offset: 3, length: 4 } },
    ] }],
} });
beforeAll(async () => {
  png = await sharp({ create: { width: 100, height: 60, channels: 3, background: "white" } }).png().toBuffer();
});
beforeEach(() => {
  vi.stubEnv("DMS_ALGT_BR1_AZURE_ENDPOINT", endpoint);
  vi.stubEnv("AZURE_DOCUMENT_INTELLIGENCE_KEY", "synthetic-key");
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { rpc.mockReset(); fetchMock.mockReset(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("binds Arabic and English to the original, and lets review retrieve without resubmitting", async () => {
  responses(submit, poll, okay, poll, okay);
  fetchMock.mockResolvedValueOnce(post()).mockResolvedValueOnce(Response.json(sample())).mockResolvedValueOnce(Response.json(sample()));
  for (const stage of ["ai_fill", "review"] as const) {
    expect(await readAzurePage({ ...scope, stage }, png, 3, signal)).toMatchObject({
      pageNumber: 3, sourceSha256: scope.sourceSha256, text: "نص Test", engine: "azure",
    });
  }
  expect(fetchMock.mock.calls.map(c => c[1].method ?? "GET")).toEqual(["POST", "GET", "GET"]);
  expect(JSON.stringify(rpc.mock.calls)).not.toMatch(/synthetic-key|نص Test/);
});
it("never posts again after a lost response", async () => {
  responses(submit, { state: "unconfirmed" });
  fetchMock.mockRejectedValueOnce(new Error("lost"));
  for (let n = 0; n < 2; n++) expect(await readAzurePage(scope, png, 1, signal)).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
it("rejects cross-origin result URLs", async () => {
  responses(submit);
  fetchMock.mockResolvedValueOnce(post("https://wrong.invalid"));
  expect(await readAzurePage(scope, png, 1, signal)).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
it("rejects missing or additional pages", async () => {
  for (const pages of [[], [...sample().analyzeResult.pages, ...sample().analyzeResult.pages]]) {
    responses(poll);
    const data = sample();
    data.analyzeResult.pages = pages;
    fetchMock.mockResolvedValueOnce(Response.json(data));
    expect(await readAzurePage(scope, png, 1, signal)).toBeUndefined();
  }
  expect(rpc).toHaveBeenCalledTimes(2);
});
it("rejects revocation before publication", async () => {
  responses(poll, { state: "denied" });
  fetchMock.mockResolvedValueOnce(Response.json(sample()));
  expect(await readAzurePage(scope, png, 1, signal)).toBeUndefined();
  expect(rpc.mock.calls.at(-1)?.[1].p_action).toBe("confirm");
});
it("keeps other scopes, stopped jobs and missing credentials offline", async () => {
  for (const local of [{ ...scope, companyId: 2 }, { ...scope, branchId: 2 }])
    expect(await readAzurePage(local, png, 1, signal)).toBeUndefined();
  expect(await readAzurePage(scope, png, 1, AbortSignal.abort())).toBeUndefined();
  expect(await readAzurePage(scope, Buffer.alloc(4_000_001), 1, signal)).toBeUndefined();
  vi.stubEnv("AZURE_DOCUMENT_INTELLIGENCE_KEY", "");
  expect(await readAzurePage(scope, png, 1, signal)).toBeUndefined();
  expect(rpc).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
