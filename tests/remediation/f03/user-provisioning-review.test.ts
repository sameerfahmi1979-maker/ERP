import { beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const ports = vi.hoisted(() => ({
  provision: vi.fn(), rpc: vi.fn(), auth: vi.fn(), insert: vi.fn(),
  operations: new Map<string, Record<string, string>>(),
}));
vi.mock("@/lib/rbac/check", async () => ({
  ...await vi.importActual("@/lib/rbac/scope"), getAuthContext: ports.auth, assertAccountActive: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: ports.rpc }) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    auth: { admin: { createUser: ports.provision } },
    from: (table: string) => {
      const conditions: Record<string, string> = {};
      const query = {
        insert: ports.insert, select: () => query,
        eq: (column: string, value: string) => { conditions[column] = value; return query; },
        maybeSingle: () => {
          if (table === "owner_companies") return { data: { id: conditions.id }, error: null };
          const prior = ports.operations.get(conditions.id);
          const match = prior && Object.keys(conditions).every(key => prior[key] === conditions[key]);
          return { data: match ? { state: "completed", profile_id: 17, stages: { profile: "created" } } : null, error: null };
        },
      };
      return query;
    },
  }),
}));
vi.mock("@/server/actions/audit", () => ({ logAudit: vi.fn(), createAuditDiff: vi.fn() }));
vi.mock("@/lib/auth/invitations", () => ({ issueAccountInvitation: vi.fn() }));
vi.mock("@/lib/auth/security-email", () => ({ sendSecurityTemplate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { createUser } from "@/server/actions/users";

const input = {
  creation_operation_id: "40e232a5-28e5-47d2-8137-36b6de27a311",
  email: "fixture@example.invalid", full_name: "Synthetic", owner_company_id: 10,
  send_invite_email: true, status: "active" as const,
};

beforeEach(() => {
  vi.resetAllMocks();
  ports.operations.clear();
  ports.auth.mockResolvedValue({
    profile: { id: 1 }, isAccountActive: true, roleAssignments: [
      { roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] },
    ],
  });
  ports.rpc.mockResolvedValue({ data: true, error: null });
  ports.insert.mockImplementation(row => {
    if (!ports.operations.has(row.id)) ports.operations.set(row.id, row);
    return { error: { code: "23505" } };
  });
});

it("acknowledges only the same request while the actor can still see the account", async () => {
  expect(await createUser(input)).toMatchObject({ success: true, data: { user_profile_id: 17 } });
  expect(await createUser({ ...input, owner_company_id: 20 })).toMatchObject({ success: false });
  expect(await createUser({ ...input, full_name: "Changed" })).toMatchObject({ success: false });
  ports.rpc.mockResolvedValueOnce({ data: false, error: null });
  expect(await createUser(input)).toMatchObject({ success: false });
  expect(ports.rpc).toHaveBeenCalledTimes(2);
  expect(ports.provision).not.toHaveBeenCalled();
});

it("excludes temporary credentials from the provisioning identity", async () => {
  const request = { ...input, temporary_password: "Synthetic-Fixture42!", send_invite_email: false };
  await createUser(request);
  const row = ports.operations.get(input.creation_operation_id);
  expect(row?.request_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(row)).not.toContain(request.temporary_password);
  expect(JSON.stringify(row)).not.toContain(createHash("sha256").update(request.temporary_password).digest("hex"));
  await createUser({ ...request, temporary_password: "Synthetic-Fixture43!" });
  expect(ports.insert.mock.calls[1][0].request_hash).toBe(row?.request_hash);
});
