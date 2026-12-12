import { scopeOptionsForOperation } from "@/lib/users/scope-options";
import { isGlobalAdmin } from "@/lib/rbac/scope";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { AdminReadError } from "@/components/erp/admin-read-error";
import { AdminReadDenied, adminReadFailure } from "@/server/reads/admin-read";
import { ERPPageHeader } from "@/components/erp/page-header";
import { AccessReviews } from "@/features/users/access-reviews";
import { directoryActions } from "@/features/users/directory-actions";
import { UsersTable } from "@/features/users/users-table";
import { AddUserDialog } from "@/features/users/add-user-dialog";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { listUserRoleOptions, listUsersPaginated } from "@/server/queries/users";
import { listUserScopeOptions } from "@/server/queries/user-scope-options";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type SearchParams = Promise<{
  page?: string;
  pageSize?: string;
  q?: string;
  status?: string;
  company?: string;
  branch?: string;
  role?: string;
  mcp?: string;
  no_role?: string;
}>;

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export default async function AdminUsersPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const ctx = await getAuthContext();
  const sp = await searchParams;

  if (!hasPermission(ctx, "users.view")) {
    return (
      <div className="p-6 space-y-4">
        <ERPPageHeader
          title="Users"
          description="User directory and management"
          breadcrumbs={[
            { label: "Dashboard", href: "/dashboard" },
            { label: "Admin" },
            { label: "Users" },
          ]}
        />
        <Card>
          <CardHeader>
            <CardTitle>Access denied</CardTitle>
            <CardDescription>You need the users.view permission.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const page = parsePositiveInt(sp.page, 1);
  const pageSize = Math.min(100, parsePositiveInt(sp.pageSize, 25));
  const search = sp.q?.trim() ?? "";
  const status = sp.status ?? "";
  const companyId = sp.company ? parsePositiveInt(sp.company, 0) : undefined;
  const branchId = sp.branch ? parsePositiveInt(sp.branch, 0) : undefined;
  const roleId = sp.role ? parsePositiveInt(sp.role, 0) : undefined;
  const mustChangePassword = sp.mcp === "1" ? true : undefined;
  const noRoleFilter = sp.no_role === "1";
  const retryParams = new URLSearchParams();
  for (const [key, value] of Object.entries(sp)) {
    if (typeof value === "string") retryParams.set(key, value);
  }
  const retryHref = retryParams.size ? `/admin/users?${retryParams}` : "/admin/users";

  const [usersResult, roles, scopeOptions] = await Promise.all([
    listUsersPaginated({
      page,
      pageSize,
      search: search || undefined,
      status: status || undefined,
      ownerCompanyId: companyId || undefined,
      branchId: branchId || undefined,
      roleId: roleId || undefined,
      mustChangePassword,
      noRoles: noRoleFilter,
    }, ctx).catch(adminReadFailure),
    listUserRoleOptions(ctx).catch(adminReadFailure),
    listUserScopeOptions().catch(() => null),
  ]);
  if (usersResult && !(usersResult instanceof AdminReadDenied)) {
    const lastPage = Math.max(1, Math.ceil(usersResult.totalCount / pageSize));
    if (page > lastPage) {
      retryParams.set("page", String(lastPage));
      redirect(`/admin/users?${retryParams}`);
    }
  }

  const organizations = scopeOptions?.companies ?? [];
  const branches = scopeOptions?.branches ?? [];
  const filters = scopeOptionsForOperation(ctx, organizations, branches, "users.view");
  const roleChoicesAvailable = Array.isArray(roles) && scopeOptions !== null;

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="User Management"
        description="Manage user profiles and role assignments"
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Admin" },
          { label: "Users" },
        ]}
        actions={hasPermission(ctx, "users.create") ? <AddUserDialog /> : null}
      />
      {(hasPermission(ctx, "users.roles.assign") || hasPermission(ctx, "users.update")) &&
        <Suspense fallback={null}><AccessReviews /></Suspense>}
      {!Array.isArray(roles) && <AdminReadError title="Role choices" failure={roles} retryHref={retryHref} />}
      {scopeOptions === null && <AdminReadError title="Company and branch choices" failure={null} retryHref={retryHref} />}
      {usersResult === null || usersResult instanceof AdminReadDenied ?
        <AdminReadError title="Users and their role assignments" failure={usersResult} retryHref={retryHref} /> :
        <Suspense fallback={<div className="p-4 text-sm text-muted-foreground">Loading users…</div>}>
        <UsersTable
          canAssignGlobal={isGlobalAdmin(ctx)}
          grantOptions={scopeOptionsForOperation(ctx, organizations, branches, "users.roles.assign")}
          actionsById={Object.fromEntries(usersResult.rows.map(user => [user.id, directoryActions(ctx, user)]))}
          data={usersResult.rows}
          totalCount={usersResult.totalCount}
          page={usersResult.page}
          pageSize={usersResult.pageSize}
          search={search}
          statusFilter={status}
          companyFilter={sp.company ?? ""}
          branchFilter={sp.branch ?? ""}
          roleFilter={sp.role ?? ""}
          mcpFilter={sp.mcp ?? ""}
          noRoleFilter={noRoleFilter}
          roles={Array.isArray(roles) ? roles : []}
          companies={filters.companies}
          branches={filters.branches}
          roleChoicesAvailable={roleChoicesAvailable}
          userProfileId={ctx.profile?.id || "default"}
          exportConfig={{
            title: "Users Report",
            subtitle: "User profiles and role assignments (current page)",
            filename: "users",
            generatedBy: ctx.profile?.full_name || ctx.profile?.display_name || "System User",
          }}
        />
        </Suspense>}
    </div>
  );
}
