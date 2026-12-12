/**
 * ERP USERS.4 — /start: Post-login smart redirect
 *
 * After login the browser is directed here. This server page calls getAuthContext()
 * once and redirects the user to the first route they are permitted to access.
 * This prevents users without dashboard.view from ever landing on /dashboard.
 */
import { redirect } from "next/navigation";
import { getAuthContext, isGlobalAdmin } from "@/lib/rbac/check";
import { getFirstPermittedRoute, getNavigationRestrictions } from "@/lib/rbac/route-access-registry";

export default async function StartPage() {
  const ctx = await getAuthContext();

  if (!ctx.profile) redirect("/login?error=erp_session");
  if (!ctx.isAccountActive) redirect("/account-disabled");
  if (ctx.profile.must_change_password) redirect("/change-password-required");

  const firstRoute = getFirstPermittedRoute(ctx.permissionCodes, isGlobalAdmin(ctx), ctx.globalPermissionCodes, getNavigationRestrictions(ctx));
  redirect(firstRoute);
}
