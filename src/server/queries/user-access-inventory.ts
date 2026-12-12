import "server-only";
import {
  assertAccountActive, getAuthContextForProfileId, hasGlobalPermission, hasPermissionInScope,
  type AuthContext,
} from "@/lib/rbac/check";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

/** Internal read only. Never return the graph, profile or account restriction reason to clients. */
export async function readUserAccessInventory(
  actor: AuthContext, profileId: number, purpose: "view" | "assignment" = "view",
) {
  assertAccountActive(actor);
  if (!Number.isSafeInteger(profileId) || profileId <= 0) throw Error("Invalid user.");
  if (actor.profile!.id === profileId) return actor;

  // A global audit reader may inspect access but cannot use that entitlement
  // to extend scoped Users administration to a different company.
  const global = purpose === "assignment"
    ? hasGlobalPermission(actor, "users.view")
    : ["users.view", "permissions.view", "audit.view"].some(code => hasGlobalPermission(actor, code));
  if (!global) {
    const scope = await (await createClient()).rpc("administrator_can_manage_identity", {
      target_profile: profileId, capability: "users.view",
    });
    if (scope.error || scope.data !== true) throw Error("Account outside administrative scope.");
  }

  const { data: target, error } = await createAdminClient().from("user_profiles")
    .select("id,status,must_change_password,owner_company_id,branch_id").eq("id", profileId).maybeSingle();
  const canView = (company: number | null, branch: number | null) =>
    global || (company !== null && hasPermissionInScope(actor, "users.view", company, branch));
  if (error || target?.id !== profileId || !canView(target.owner_company_id, target.branch_id)) {
    throw Error("Account unavailable.");
  }
  if (target.status !== "active" || target.must_change_password !== false) return null;

  // The server-only graph excludes expired grants, invalid administrator identities,
  // inactive tenants and mismatched parents. Recheck each scope in this snapshot.
  const subject = await getAuthContextForProfileId(profileId);
  if (subject.profile?.id !== profileId || !canView(subject.profile.owner_company_id, subject.profile.branch_id) ||
      !subject.roleAssignments?.every(a => canView(a.ownerCompanyId, a.branchId))) {
    throw Error("Account scope changed.");
  }
  return subject;
}
