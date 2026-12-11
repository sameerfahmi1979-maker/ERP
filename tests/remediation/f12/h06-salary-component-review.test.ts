import {beforeEach, expect, it, vi} from "vitest";

const m = vi.hoisted(() => ({auth: vi.fn(), rpc: vi.fn(), refresh: vi.fn()}));
vi.mock("@/lib/rbac/check", () => ({getAuthContext: m.auth}));
vi.mock("@/lib/supabase/server", () => ({createClient: async () => ({rpc: m.rpc})}));
vi.mock("next/cache", () => ({revalidatePath: m.refresh}));

import {decideComponentReview, readComponentReviews} from "@/server/actions/hr/salary-component-review";

const request = {employee: 4, review: "da0275cf-6035-4559-9b99-a7f0b10b7527",
  operation: "b30b6659-acde-4d1a-80eb-acd40faf5bd3", approve: true, reason: "Terms matched"};
const receipt = {review: request.review, operation: request.operation, state: "approved", replayed: true};
const proposal = {id: request.review, component_id: 16, requested_at: "2026-12-01T10:00:00+00:00", requested_by: 1,
  action: "create", original_terms: null, original_type: null, proposed_type: "Basic", currency: "AED", can_decide: true, current_source: true,
  terms: {component_type_id: 7, amount: 2000, effective_from: "2026-12-01", effective_to: null, is_active: true, notes: null}};

beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockResolvedValue({profile: {id: 3}, isAccountActive: true, permissionCodes: ["hr.payroll.view","hr.payroll.manage"]});
});

it("keeps the exact actor-owned decision identity for a confirmed replay", async () => {
  m.rpc.mockResolvedValue({data: receipt});
  expect(await decideComponentReview(request)).toEqual({success: true, data: receipt});
  expect(m.rpc).toHaveBeenCalledWith("h06_decide_component", {p_employee: 4, p_review: request.review,
    p_operation: request.operation, p_approve: true, p_reason: "Terms matched"});
  expect(m.refresh).toHaveBeenCalledOnce();
});
it("does not accept a fabricated action, scope or plaintext salary in a decision", async () => {
  expect(await decideComponentReview({...request, amount: 3000, actor: 3})).toMatchObject({success: false, uncertain: false});
  expect(m.rpc).not.toHaveBeenCalled();
});
it("rejects incomplete access before reading amounts or making a decision", async () => {
  m.auth.mockResolvedValue({profile: {id: 3}, isAccountActive: true, permissionCodes: ["hr.payroll.view"]});
  expect(await readComponentReviews(4,0)).toEqual({success: false, denied: true});
  expect(await decideComponentReview(request)).toMatchObject({success: false, denied: true});
  expect(m.rpc).not.toHaveBeenCalled();
});
it("separates a locked period from a lost response and a mismatched receipt", async () => {
  m.rpc.mockResolvedValueOnce({error: {code: "PT409"}}).mockRejectedValueOnce(Error("lost")).mockResolvedValueOnce({data: {...receipt,state: "rejected"}});
  expect(await decideComponentReview(request)).toMatchObject({success: false, uncertain: false, error: expect.stringMatching(/locked payroll/)});
  for (let index = 0; index < 2; index++) expect(await decideComponentReview(request)).toMatchObject({success: false, uncertain: true});
  expect(m.refresh).not.toHaveBeenCalled();
});
it("reads scoped pending terms and rejects a malformed queue instead of showing it as empty", async () => {
  m.rpc.mockResolvedValueOnce({data: [proposal]}).mockResolvedValueOnce({data: [{...proposal,terms: {}}]});
  expect(await readComponentReviews(4,0)).toEqual({success: true, rows: [proposal], more: false});
  expect(await readComponentReviews(4,0)).toEqual({success: false, denied: false});
});
