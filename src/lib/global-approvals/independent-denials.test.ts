import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAuthContext, hasPermission, hasPermissionsInScope, hasTransferPermission, requirePermission,
} from "@/lib/rbac/check";
import { approvalCommand, reconcileApprovalReceipt, type ApprovalReservation } from "./decisions";
import { approvalActions } from "./registry";
import { resolveApprovalPolicy, type ApprovalPolicyInput } from "./policy";

// Only mock the two Supabase boundaries. Exercise the real graph parser, assignment
// checks, routing and receipt reader together with synthetic database responses.
const db = vi.hoisted(() => ({ getUser: vi.fn(), session: vi.fn(), graph: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: db.getUser }, rpc: db.session }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: db.graph }) }));

const userId = "00000000-0000-4000-8000-000000000001";
const scope = { companyId: 10, branchId: 101 };
const sibling = { companyId: 10, branchId: 102 };
const other = { companyId: 20, branchId: 201 };
const act = "dms.approvals.act";
const sensitive = "dms.documents.view.hr";
const required = [act, sensitive];
const at = "2026-12-11T10:00:00+04:00";

function assignment(role: number, target: { companyId: number | null; branchId: number | null }) {
  return { role_id: role, owner_company_id: target.companyId, branch_id: target.branchId };
}

function graph(...assignments: ReturnType<typeof assignment>[]) {
  return {
    profile: {
      id: 5, auth_user_id: userId, status: "active", must_change_password: false,
      owner_company_id: scope.companyId, branch_id: scope.branchId,
    },
    assignments,
    roles: [
      { id: 1, role_code: "reviewer" }, { id: 2, role_code: "reader" },
      { id: 3, role_code: "hr_reviewer" }, { id: 4, role_code: "system_admin" },
    ],
    links: [
      { role_id: 1, permission_id: 11 }, { role_id: 2, permission_id: 12 },
      { role_id: 3, permission_id: 11 }, { role_id: 3, permission_id: 12 },
    ],
    permissions: [{ id: 11, permission_code: act }, { id: 12, permission_code: sensitive }],
  };
}

function serve(data: ReturnType<typeof graph>) {
  db.graph.mockResolvedValue({ data, error: null });
}

beforeEach(() => {
  vi.resetAllMocks();
  db.getUser.mockResolvedValue({ data: { user: { id: userId } }, error: null });
  db.session.mockResolvedValue({ data: true, error: null });
  serve(graph(assignment(3, scope)));
});

const input: Omit<ApprovalPolicyInput, "authorized"> = {
  ...scope, registered: true, at, action: "dms.document.file", module: "dms", subtype: "staff_record",
  allowAutomatic: false, supportedModes: ["single"], facts: { risk: "high" }, eligibleRoleIds: [8],
  policies: [{
    policyId: "restricted", version: 1, status: "published", ...scope, inheritGlobal: false,
    module: "dms", action: "dms.document.file", subtype: "staff_record", effectiveFrom: at, effectiveUntil: null,
    mode: "single", conditions: { risk: "high" }, steps: [{ roleId: 8, rule: "one" }],
  }],
};

async function preview() {
  const ctx = await getAuthContext();
  const authorized = hasPermissionsInScope(ctx, required, scope.companyId, scope.branchId);
  return resolveApprovalPolicy({ ...input, authorized });
}

const denied = { status: "deny", reason: "not_authorized", policy: null, steps: [] };

describe("T02 / T03 — no authority from aggregated or stale capabilities", () => {
  it.each([
    ["a foreign company", other], ["a sibling branch", sibling], ["a different role in the same branch", scope],
  ] as const)("cannot combine an action here with sensitivity from %s", async (_, target) => {
    serve(graph(assignment(1, scope), assignment(2, target)));
    const ctx = await getAuthContext();
    expect(required.every(code => hasPermission(ctx, code))).toBe(true);
    expect(await preview()).toEqual(denied);
    await expect(requirePermission(act, scope, [sensitive])).rejects.toThrow("Forbidden");
  });

  it("revoking one assignment preserves another without inheriting the home branch", async () => {
    serve(graph(assignment(3, scope), assignment(3, other)));
    const active = await getAuthContext();
    expect(hasTransferPermission(active, required, scope, other)).toBe(true);
    expect(hasTransferPermission(active, required, scope, sibling)).toBe(false);
    expect((await preview()).status).toBe("route");
    serve(graph(assignment(3, other)));
    expect(await preview()).toEqual(denied);
    const revoked = await getAuthContext();
    expect(hasPermissionsInScope(revoked, required, other.companyId, other.branchId)).toBe(true);
    expect(hasTransferPermission(revoked, required, scope, other)).toBe(false);
    expect(hasTransferPermission(revoked, required, other, scope)).toBe(false);
  });

  it("rejects malformed elevated assignments and unbound branches", async () => {
    serve(graph(assignment(4, scope), assignment(3, { companyId: null, branchId: scope.branchId })));
    expect(await preview()).toEqual(denied);
  });

  it("global administration does not substitute for explicit decision grants", async () => {
    const elevated = graph(assignment(4, { companyId: null, branchId: null }), assignment(3, other));
    serve(elevated);
    const ctx = await getAuthContext();
    expect(hasPermission(ctx, "erp.admin")).toBe(true);
    expect(hasPermissionsInScope(ctx, ["unregistered.permission"], scope.companyId, scope.branchId)).toBe(false);
    expect(hasTransferPermission(ctx, required, other, scope)).toBe(false);
    expect(await preview()).toEqual(denied);
    await expect(requirePermission(act, scope, [sensitive])).rejects.toThrow("Forbidden");
    elevated.links.push({ role_id: 4, permission_id: 11 }, { role_id: 4, permission_id: 12 });
    serve(elevated);
    expect((await preview()).status).toBe("route");
  });

  it("does not widen a branch assignment to an unbranched record or global configuration", async () => {
    await expect(requirePermission(act, scope, [sensitive])).resolves.toBeDefined();
    await expect(requirePermission(act, { ...scope, branchId: null })).rejects.toThrow("Forbidden");
    await expect(requirePermission(act)).rejects.toThrow("Forbidden");
  });

  it.each([false, null, "true", 1])("fails closed on a non-true session response (%j) before graph lookup", async value => {
    db.session.mockResolvedValue({ data: value, error: null });
    expect(await preview()).toEqual(denied);
    expect(db.session).toHaveBeenCalledWith("f03_current_session_valid");
    expect(db.graph).not.toHaveBeenCalled();
  });

  it("does not trust a cached identity or session result accompanied by an error", async () => {
    db.getUser.mockResolvedValueOnce({ data: { user: { id: userId } }, error: { code: "expired" } });
    expect(await preview()).toEqual(denied);
    expect(db.session).not.toHaveBeenCalled();
    db.session.mockResolvedValueOnce({ data: true, error: { code: "revoked" } });
    expect(await preview()).toEqual(denied);
    expect(db.graph).not.toHaveBeenCalled();
  });

  it("rejects an authentication graph for a different identity", async () => {
    const foreign = graph(assignment(3, scope));
    foreign.profile.auth_user_id = "00000000-0000-4000-8000-000000000002";
    serve(foreign);
    await expect(preview()).rejects.toThrow("Unable to resolve authorization context");
    expect(db.graph).toHaveBeenCalledWith("erp_current_auth_graph", { p_auth_user_id: userId });
  });
});

describe("T03 / T04 — registry limits survive permissive caller flags", () => {
  const fallback = [{ roleId: 8, rule: "one" as const }];
  function automatic(action: string, mode: "automatic" | "exception_only", hint: ApprovalPolicyInput["supportedModes"]) {
    const moduleCode = action.split(".")[0];
    return resolveApprovalPolicy({
      ...input, module: moduleCode, action, authorized: true, registered: true, exception: false,
      allowAutomatic: true, supportedModes: hint,
      policies: [{
        ...input.policies[0], action, module: moduleCode, mode, steps: [],
        ...(mode === "exception_only" ? { fallback } : {}),
      }],
    });
  }

  it("keeps database and application action ceilings identical", () => {
    // Source parity only. Permissions and effective database behavior require native rehearsal.
    const sql = readFileSync("supabase/migrations/20261211120100_global_approval_policies.sql", "utf8");
    const seed = sql.match(/insert\s+into\s+erp_private\.global_approval_registry\b[^;]*?values\s+([^;]+);/i)?.[1];
    expect(seed).toBeDefined();
    const rows = Array.from((seed ?? "").matchAll(/\(\s*'([^']+)'\s*,\s*array\s*\[([^\]]+)\]\s*\)/gi),
      ([, action, modes]) => ({ action, modes: Array.from(modes.matchAll(/'([^']+)'/g), match => match[1]).sort() }));
    const registry = approvalActions.map(({ action, modes }) => ({ action, modes: [...modes].sort() }));
    const byAction = (a: { action: string }, b: { action: string }) => a.action.localeCompare(b.action);
    expect(rows.sort(byAction)).toEqual(registry.sort(byAction));
    expect(new Set(rows.map(row => row.action)).size).toBe(rows.length);
  });

  it("holds a plausible but unregistered action even with a fabricated registry match", () => {
    expect(automatic("dms.document.unregistered", "automatic", ["automatic"]))
      .toMatchObject({ status: "hold", policy: null, steps: [] });
  });

  it.each(["automatic", "exception_only"] as const)("cannot enable %s by omitting or widening native capabilities", mode => {
    const protectedActions = approvalActions.filter(row => !row.modes.includes(mode)).map(row => row.action);
    expect(protectedActions).toEqual(expect.arrayContaining([
      "admin.access.grant", "admin.policy.publish", "finance.bank.verify", "hr.wps.release", "dms.document.dispose",
    ]));
    for (const action of protectedActions) {
      for (const hint of [undefined, [mode]]) {
        expect(automatic(action, mode, hint), action).toMatchObject({ status: "hold", steps: [] });
      }
    }
    // A genuine allowed route still has to pass the adapter's narrower ceiling.
    expect(automatic("dms.document.file", mode, [mode]).status).toBe("route");
    expect(automatic("dms.document.file", mode, ["single"]).status).toBe("hold");
  });
});

const claim: ApprovalReservation = {
  ...scope, action: input.action, subject: "intake-1", occurrence: "initial", revision: "v1",
  requestId: "00000000-0000-4000-8000-000000000003", operationId: "00000000-0000-4000-8000-000000000004",
  digest: "a".repeat(64), reservedBy: 7,
};
const receipt = { ...claim, status: "committed", nativeReference: "private-ref", committedAt: at };

async function authorizeCurrentRead(target: ApprovalReservation) {
  return hasPermissionsInScope(await getAuthContext(), required, target.companyId, target.branchId);
}

describe("T06 / T26 — reauthorize before receipt disclosure", () => {
  it("does not disclose a previous result or query native state after the session expires", async () => {
    const readNativeReceipt = vi.fn().mockResolvedValue(receipt);
    const adapter = { authorizeCurrentRead, readNativeReceipt };
    await expect(reconcileApprovalReceipt(claim, adapter)).resolves.toEqual({
      status: "completed", operationId: claim.operationId, nativeReference: receipt.nativeReference, committedAt: at,
    });
    db.session.mockResolvedValue({ data: false, error: null });
    await expect(reconcileApprovalReceipt(claim, adapter)).rejects.toThrow("approval_access_denied");
    expect(readNativeReceipt).toHaveBeenCalledTimes(1);
  });

  it.each(["moved", "forced-password", "suspended", "session-revoked"])(
    "stops disclosure if access changes during lookup (%s)", async change => {
      const readNativeReceipt = vi.fn(async () => {
        const updated = graph(assignment(3, change === "moved" ? sibling : scope));
        if (change === "forced-password") updated.profile.must_change_password = true;
        if (change === "suspended") updated.profile.status = "suspended";
        if (change === "session-revoked") db.session.mockResolvedValue({ data: false, error: null });
        serve(updated);
        return receipt;
      });
      await expect(reconcileApprovalReceipt(claim, { authorizeCurrentRead, readNativeReceipt }))
        .rejects.toThrow("approval_access_denied");
      expect(db.getUser).toHaveBeenCalledTimes(2);
      expect(readNativeReceipt).toHaveBeenCalledExactlyOnceWith(claim.operationId);
    },
  );

  it.each(["action", "subject", "occurrence", "revision"] as const)(
    "holds a padded %s instead of accepting a different native identity", async field => {
      const readNativeReceipt = async () => ({ ...receipt, [field]: receipt[field] + " " });
      await expect(reconcileApprovalReceipt(claim, { authorizeCurrentRead, readNativeReceipt }))
        .resolves.toEqual({ status: "reconciliation", operationId: claim.operationId });
    },
  );
});

describe("T04 — untrusted input cannot set approval authority", () => {
  const vote = {
    kind: "decide", requestId: claim.requestId, revision: claim.revision, step: 1,
    idempotencyKey: "00000000-0000-4000-8000-000000000005", reason: "Reviewed", principalId: 8, decision: "approve",
  };
  it("allows the vote shape but refuses injected server facts and execution fields", () => {
    expect(approvalCommand.safeParse(vote).success).toBe(true);
    for (const [field, value] of Object.entries({
      ...scope, authorized: true, actorId: 8, allowAutomatic: true, registered: true, eligibleRoleIds: [8],
      mode: "automatic", facts: input.facts, policy: input.policies[0], operationId: claim.operationId,
      reservedBy: 8, nativeReference: receipt.nativeReference, status: "completed", override: true,
    })) {
      expect(approvalCommand.safeParse({ ...vote, [field]: value }).success, field).toBe(false);
    }
  });
});
