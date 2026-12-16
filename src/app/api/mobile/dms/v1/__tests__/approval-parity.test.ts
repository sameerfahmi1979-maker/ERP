import {beforeEach, describe, expect, it, vi} from "vitest";
import {POST} from "../route";
import {approveDocument, rejectDocument} from "@/server/actions/dms/document-approvals";

const db = vi.hoisted(() => ({
  auth: vi.fn(), single: vi.fn(), rpc: vi.fn(), read: vi.fn(), audit: vi.fn(),
  complete: vi.fn(), search: vi.fn(),
}));
vi.mock("@/lib/rbac/check", async original => ({
  ...await original<typeof import("@/lib/rbac/check")>(), getAuthContext: db.auth,
}));
vi.mock("@/lib/supabase/server", () => ({createClient: async () => ({
  rpc: db.rpc, from: () => {
    const query = {select: () => query, eq: () => query, is: () => query, single: db.single};
    return query;
  },
})}));
vi.mock("@/server/actions/audit", () => ({logAudit: db.audit}));
vi.mock("@/lib/rbac/employee-access", () => ({getLinkedEmployeeId: async () => null}));
vi.mock("@/server/reads/dms-approvals", () => ({readDmsApprovals: db.read}));
vi.mock("@/server/actions/dms/renewals", () => ({
  completeDmsRenewalRequest: db.complete, searchDmsDocumentsForRenewalReplacement: db.search,
}));
vi.mock("next/cache", () => ({revalidatePath: vi.fn()}));

const post = (body: unknown) => POST(new Request("https://example.invalid/api/mobile/dms/v1", {
  method: "POST", headers: {"content-type": "application/json", authorization: "Bearer a.b.c"},
  body: JSON.stringify(body),
}));
const selected = {op: "approvalAction", documentId: 7, approvalId: 20, decision: "approve", comment: "Reviewed"};
const submitted = {id: 7, document_no: "TEST-7", status: "pending_review", approval_status: "pending_approval", submitted_by: 8};
const current = {success: true, data: {record: {documentId: 7, currentApprovalId: 20, canApprove: true, canReject: true}}};
const receipt = (approvalStatus: string) => ({
  approvalId: 22, approvalStatus, pending: approvalStatus === "pending_approval", requiresRole: null,
});

beforeEach(() => {
  vi.resetAllMocks();
  db.auth.mockResolvedValue({profile: {id: 11, must_change_password: false}, isAccountActive: true,
    accountStatus: "active", roleAssignments: [], roleCodes: [], permissionCodes: ["dms.approvals.act","dms.renewals.manage"]});
  db.single.mockResolvedValue({data: submitted, error: null});
  db.read.mockResolvedValue(current);
});

describe("T27 mobile and web approval parity", () => {
  it("distinguishes the signed candidate from the employee release and advertises the contract", async () => {
    const response = await post({op: "profile"});
    expect(await response.json()).toMatchObject({success: true, data: {
      latestRelease: {versionName: "5.0.0", versionCode: 11},
      signedCandidate: {versionName: "1.0", versionCode: 20, releaseBuild: 7},
      decisionContract: {approvalIdRequired: true, renewalReviewRequired: true},
    }});
  });

  it("freezes the queue step and refuses the offline decision after web rejection", async () => {
    db.read.mockResolvedValueOnce({success: true, data: {rows: [{documentId: 7, currentApprovalId: 20,
      approvalStatus: "pending_approval", canAct: true, isRedacted: false}], totalCount: 1}});
    const queue = await (await post({op: "tasks", kind: "approvals", page: 1})).json();
    const row = queue.data.rows[0];
    expect(row).toMatchObject({documentId: 7, approvalId: 20, canAct: true});
    db.rpc.mockResolvedValueOnce({data: receipt("rejected"), error: null});
    const outcome = await rejectDocument(7, 20, {reason: "Needs correction"});
    expect(outcome).toEqual({success: true, data: receipt("rejected")});
    db.read.mockResolvedValueOnce({success: true, data: {record: {currentApprovalId: null, canApprove: false}}});
    const response = await post({...selected, approvalId: row.approvalId});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({success: false, code: "source_changed", error: expect.stringMatching(/refresh/i)});
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("f05_transition_document_approval",
      expect.objectContaining({document_id: 7, approval_id: 20, operation: "reject"}));
    expect(db.audit).toHaveBeenCalledTimes(1);
  });

  it.each(["approve","reject"])("reports a locked revision conflict after the mobile %s precheck", async decision => {
    db.rpc.mockResolvedValueOnce({error: {code: "PT409"}});
    const response = await post({...selected, decision});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({code: "source_changed", error: expect.stringMatching(/refresh/i)});
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("f05_transition_document_approval",
      expect.objectContaining({document_id: 7, approval_id: 20, operation: decision}));
    expect(db.audit).not.toHaveBeenCalled();
  });

  it("detects a web commit between the queue read and writer preflight", async () => {
    db.single.mockResolvedValueOnce({data: {...submitted, approval_status: "approved"}});
    expect((await post({...selected, decision: "reject"})).status).toBe(409);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each(["approved","pending_approval","rejected"])("returns the same native %s receipt on either channel", async status => {
    db.rpc.mockResolvedValue({data: receipt(status), error: null});
    const decision = status === "rejected" ? "reject" : "approve";
    const web = decision === "reject" ? await rejectDocument(7, 20, {reason: selected.comment, comment: selected.comment})
      : await approveDocument(7, 20, {comment: selected.comment});
    const mobile = await post({...selected, decision});
    expect(web).toEqual({success: true, data: receipt(status)});
    expect(await mobile.json()).toEqual(web);
    expect(db.rpc.mock.calls[1]).toEqual(db.rpc.mock.calls[0]);
  });

  it("never treats a contradictory rejection receipt as confirmed", async () => {
    db.rpc.mockResolvedValueOnce({data: receipt("approved"), error: null});
    expect(await (await post({...selected, decision: "reject"})).json()).toMatchObject({success: false, uncertain: true});
    expect(db.audit).not.toHaveBeenCalled();
  });

  it.each([
    {op: "approvalAction", documentId: 7, decision: "approve", comment: ""},
    {op: "renewalComplete", requestId: 2, replacementDocumentId: 9, notes: ""},
  ])("directs incompatible $op clients to upgrade before any data lookup", async body => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({success: false, code: "upgrade_required", error: expect.stringMatching(/update the app/i)});
    expect(db.auth).not.toHaveBeenCalled();
    expect(db.complete).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each([null, 0, -1, "20", 1.2, Number.MAX_SAFE_INTEGER + 1])("rejects malformed step %s without looking up a replacement", async approvalId => {
    const response = await post({...selected, approvalId});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({code: "invalid_request"});
    expect(db.read).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("passes the selected renewal candidate and both versions through unchanged", async () => {
    const row = {id: 9, original_document_id: 7, original_version_id: 42, current_version_id: 51,
      expiry_date: null, review_digest: "a".repeat(64)};
    db.search.mockResolvedValueOnce({success: true, data: {rows: [row], nextBefore: null}});
    const candidates = await post({op: "renewalCandidates", requestId: 2, query: "Test", before: null});
    expect(db.search).toHaveBeenCalledExactlyOnceWith(2,"Test",null);
    const [choice] = (await candidates.json()).data.rows;
    db.complete.mockResolvedValueOnce({success: true, data: {renewalId: 2, status: "renewed"}});
    const response = await post({op: "renewalComplete", requestId: 2, replacementDocumentId: choice.id,
      replacementVersionId: choice.current_version_id, originalDocumentId: choice.original_document_id,
      originalVersionId: choice.original_version_id, reviewDigest: choice.review_digest, expiryDate: choice.expiry_date, notes: ""});
    expect(response.status).toBe(200);
    expect(db.complete).toHaveBeenCalledExactlyOnceWith(2, {replacement_document_id: 9, replacement_version_id: 51,
      original_document_id: 7, original_version_id: 42, review_digest: row.review_digest, new_expiry_date: null, notes: ""});
  });
});
