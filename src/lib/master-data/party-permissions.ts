import type { AuthContext } from "@/lib/rbac/check";
import { hasGlobalPermission } from "@/lib/rbac/scope";

// Legacy grants cover the shared party overview only. Child records, types,
// lifecycle actions and numbering have independent permission checks.
export function canReadPartyOverview(ctx: AuthContext) {
  return hasGlobalPermission(ctx, "master_data.parties.view") || hasGlobalPermission(ctx, "master_data.party_master.view");
}

export function canEditPartyOverview(ctx: AuthContext) {
  return canReadPartyOverview(ctx) &&
    (hasGlobalPermission(ctx, "master_data.parties.edit") || hasGlobalPermission(ctx, "master_data.party_master.manage"));
}

export function canCreateParty(ctx: AuthContext) {
  return canReadPartyOverview(ctx) && hasGlobalPermission(ctx, "master_data.parties.create") &&
    hasGlobalPermission(ctx, "numbering.rules.generate");
}
