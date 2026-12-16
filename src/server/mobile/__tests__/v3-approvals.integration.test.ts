import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/mobile/work/v3/route";

// Exercise the route envelope, real context admission, consolidated web inbox,
// V3 projection and native F11 receipt validators against synthetic records.
const db = vi.hoisted(() => ({
  auth: vi.fn(), from: vi.fn(), rpc: vi.fn(), time: vi.fn(),
}));
vi.mock("@/lib/rbac/check", async load => ({
  ...(await load<typeof import("@/lib/rbac/check")>()), getAuthContext: db.auth,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: db.rpc, from: db.from }) }));
vi.mock("@/server/reads/hr-time", () => ({ readHrTime: db.time }));
vi.mock("../v3-access", () => ({
  assertFeedAccess: async () => undefined,
  access: async () => ({ queues: {}, employeeId: null, shortcuts: ["inbox"], accessWarnings: [], accessRevision: "a" }),
}));
vi.mock("@/server/mobile/v3-activity", () => ({ notifications: vi.fn() }));
vi.mock("../hr", () => ({ dispatchHr: vi.fn() }));
vi.mock("../dms", () => ({ actOnMobileApproval: vi.fn(), mobileCapabilities: () => ({}), readMobileTasks: vi.fn() }));
vi.mock("@/server/reads/global-approval-workflows", () => ({ eligibleKinds: vi.fn(), readWorkflowItem: vi.fn() }));
vi.mock("@/server/reads/work-queues", () => ({ readWorkQueue: vi.fn(), readWorkQueueScopes: vi.fn() }));
vi.mock("@/server/reads/hr-action-inquiries", () => ({ readHrActionInquiry: vi.fn() }));
vi.mock("@/server/reads/dms-approvals", () => ({ readDmsApprovals: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const operationId = "e34f58de-c967-4c81-85bd-49f67140b45e";
const reviewToken = "5".repeat(64);
const leave = { id: 7, employee_id: 45, workspace_revision: 4,
  start_date: "2026-11-01", end_date: "2026-11-02", leave_type_id: 12 };
const row = { ...leave, approval_status: "pending", total_days: 2, employee: { full_name_en: "Private subject" } };
const permissionCodes = ["hr.leave.view", "hr.leave.manage", "hr.leave.approve"];
function reviewer(id: number) {
  return { profile: { id, auth_user_id: "reviewer-" + id, must_change_password: false },
    isAccountActive: true, accountStatus: "active", permissionCodes, roleCodes: ["reviewer"],
    roleAssignments: [{ roleId: 3, roleCode: "reviewer", ownerCompanyId: 2, branchId: 4, permissionCodes }] };
}
function request(body: unknown) {
  return POST(new Request("https://example.invalid/api/mobile/work/v3", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer fake.credential.only" },
    body: JSON.stringify(body),
  }));
}
async function firstItem() {
  const response = await request({ op: "feed", home: false });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const result = await response.json();
  expect(result.data.warnings).toEqual([]);
  expect(JSON.stringify(result)).not.toContain(reviewToken);
  expect(JSON.stringify(result)).not.toContain("Private subject");
  return result.data.items[0];
}
const writes = () => db.rpc.mock.calls.filter(call => call[0] === "f11_mutate_time_child" || call[0] === "global_hr_record_leave_first");

let stage: "first" | "final" | "done";
beforeEach(() => {
  vi.resetAllMocks();
  stage = "first";
  db.auth.mockResolvedValue(reviewer(11));
  db.time.mockImplementation(async () => {
    const rows = stage === "done" ? [] : [row];
    return { success: true, data: { kind: "leave", rows, totalCount: rows.length } };
  });
  db.from.mockImplementation((table: string) => {
    const q = { select: () => q, eq: () => q, is: () => q,
      maybeSingle: async () => ({ data: table === "employees" ? { id: 45 } : leave, error: null }) };
    return q;
  });
  db.rpc.mockImplementation(async (name: string, args: { p_operation: string }) => {
    switch (name) {
      case "global_hr_inbox_authority":
        return { data: stage === "final" ? [{ id: 7, revision: 4, can_approve: true, can_reject: false }] : [] };
      case "global_hr_leave_first_reviews":
        return { data: stage === "first" ? [{ id: 7, revision: 4, review_token: reviewToken }] : [] };
      case "global_hr_record_leave_first":
        stage = "final";
        return { data: { id: 7, revision: 4, operation: args.p_operation, replayed: false, status: "awaiting_second_review" } };
      case "t01_leave_approval_opening": return { data: { required: false, choices: [] } };
      case "global_hr_can_decide_time": return { data: stage === "final" };
      case "f11_mutate_time_child":
        stage = "done";
        return { data: { kind: "leave-request", id: 7, employee_id: 45, operation_id: args.p_operation,
          revision: "5", replayed: false } };
      default: throw Error("Unexpected RPC");
    }
  });
});

describe("V3 mobile decision route and native leave receipts", () => {
  it("separates consecutive reviews and never forwards a retried decision to the next reviewer", async () => {
    const first = await firstItem();
    expect(first.actions).toEqual(["review"]);
    const vote = { op: "decide", action: "review", id: first.id, revision: first.revision, operationId };
    const response = await request(vote);
    expect(response.status).toBe(200);
    expect((await response.json()).data.status).toMatch(/awaiting independent review/i);
    expect(writes()).toEqual([["global_hr_record_leave_first", {
      p_employee: 45, p_id: 7, p_revision: 4, p_operation: operationId, p_token: reviewToken,
    }]]);
    db.auth.mockResolvedValue(reviewer(12));
    expect((await request(vote)).status).toBe(409);
    const second = await firstItem();
    expect(second.actions).toEqual(["approve"]);
    const approval = { ...vote, id: second.id, revision: second.revision, action: "approve",
      operationId: "bec2394a-fd03-4723-8e25-17176f1dc7c4" };
    expect((await request({ ...approval, action: "reject", reason: "No" })).status).toBe(403);
    expect((await request(approval)).status).toBe(200);
    expect((await request(approval)).status).toBe(409);
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual(["f11_mutate_time_child", {
      p_kind: "leave-request", p_employee: 45, p_id: 7, p_revision: "4", p_operation: approval.operationId,
      p_action: "approve", p_data: {},
    }]);
  });
  it("rejects a substituted reviewer, forged employee identity or revoked scope", async () => {
    const first = await firstItem();
    const vote = { op: "decide", action: "review", id: first.id, revision: first.revision, operationId };
    expect((await request({ ...vote, employeeId: 123 })).status).toBe(422);
    db.auth.mockResolvedValue(reviewer(33));
    expect((await request(vote)).status).toBe(409);
    db.auth.mockResolvedValue({ ...reviewer(11), roleAssignments: [], permissionCodes: [] });
    expect((await request(vote)).status).toBe(403);
    expect(writes()).toEqual([]);
  });
});
