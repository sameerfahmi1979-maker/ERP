import type { AuthContext } from "@/lib/rbac/check";
import { hasPermission } from "@/lib/rbac/scope";

export function canUseAiSearch(ctx: AuthContext): boolean {
  return hasPermission(ctx, "ai.search.use") || hasPermission(ctx, "ai.common.admin");
}

export function canSearch(ctx: AuthContext): boolean {
  return canUseAiSearch(ctx) || hasPermission(ctx, "ai.search.view");
}

export function canSearchDocuments(ctx: AuthContext): boolean {
  return canSearch(ctx) && (hasPermission(ctx, "dms.documents.view") || hasPermission(ctx, "dms.admin"));
}
