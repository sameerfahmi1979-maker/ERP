import { ERPExportMenu } from "@/components/erp/export/erp-export-menu";
import { AdminReadError } from "@/components/erp/admin-read-error";
import { adminReadFailure } from "@/server/reads/admin-read";
import { ERPPageHeader } from "@/components/erp/page-header";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PermissionCommandCenter } from "@/features/permissions/permission-command-center";
import { traceRequest } from "@/lib/performance/request";
import { traceSpan } from "@/lib/performance/trace";
import { hasGlobalPermission, isGlobalAdmin } from "@/lib/rbac/check";
import { getAllRolePermissions, listPermissionRoles, listPermissions } from "@/server/queries/permissions";
import { getRenderAuthContext } from "@/server/reads/render-auth-context";
import { Shield } from "lucide-react";

export default function AdminPermissionsPage() {
  return traceRequest("permissions.page", renderPermissionsPage);
}

async function renderPermissionsPage() {
  const ctx = await getRenderAuthContext();

  if (!hasGlobalPermission(ctx, "permissions.view")) {
    return (
      <div className="p-6 space-y-4">
        <ERPPageHeader
          title="Role Permission Center"
          description="Select a role and module, then review changes before saving."
          breadcrumbs={[
            { label: "Dashboard", href: "/dashboard" },
            { label: "Admin" },
            { label: "Permissions" },
          ]}
        />
        <Card>
          <CardHeader>
            <CardTitle>Access denied</CardTitle>
            <CardDescription>Ask a Global System administrator for View permissions (permissions.view) at Global System scope. To change grants, you also need Manage roles (roles.manage).</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const [permissions, roles, rolePermissions] = await Promise.all([
    traceSpan("permissions.list", () => listPermissions(ctx)).catch(adminReadFailure),
    traceSpan("permissions.roles", () => listPermissionRoles(ctx)).catch(adminReadFailure),
    traceSpan("permissions.grants", () => getAllRolePermissions(ctx)).catch(adminReadFailure),
  ]);

  if (!Array.isArray(permissions) || !permissions.length || !Array.isArray(roles) || !roles.length || !Array.isArray(rolePermissions)) {
    return <div className="p-6 space-y-4">
      {(!Array.isArray(permissions) || !permissions.length) && <AdminReadError title="Permission catalog" failure={Array.isArray(permissions) ? null : permissions} retryHref="/admin/permissions" />}
      {(!Array.isArray(roles) || !roles.length) && <AdminReadError title="Role catalog" failure={Array.isArray(roles) ? null : roles} retryHref="/admin/permissions" />}
      {!Array.isArray(rolePermissions) && <AdminReadError title="Role permissions" failure={rolePermissions} retryHref="/admin/permissions" />}
    </div>;
  }

  const canManage = hasGlobalPermission(ctx, "roles.manage");

  const exportData = await traceSpan("permissions.export", async () => permissions.map(perm => ({
    ...perm,
    is_visible_text: perm.is_visible ? "Yes" : "No",
    is_system_permission_text: perm.is_system_permission ? "Yes" : "No",
  })));

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="Role Permission Center"
        description="Select a role and module, then review changes before saving."
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Admin" },
          { label: "Permissions" },
        ]}
        actions={
          <div className="flex items-center gap-2">
            <ERPExportMenu
              title="Permissions Report"
              subtitle="System permissions catalog"
              filename="permissions"
              data={exportData}
              columns={[
                { key: "id", header: "ID", width: 10 },
                { key: "permission_code", header: "Permission Code", width: 25 },
                { key: "permission_name", header: "Permission Name", width: 30 },
                { key: "display_name", header: "Display Name", width: 30 },
                { key: "module_code", header: "Module Code", width: 18 },
                { key: "action_code", header: "Action Code", width: 15 },
                { key: "description", header: "Description", width: 35 },
                { key: "is_visible_text", header: "Visible", width: 10 },
                { key: "is_system_permission_text", header: "System Permission", width: 15 },
                { key: "sort_order", header: "Sort Order", width: 12 },
              ]}
              generatedBy={ctx.profile?.full_name || ctx.profile?.display_name || "System User"}
              size="sm"
            />
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Shield className="h-3.5 w-3.5" />
              <span>{permissions.length} permissions</span>
            </div>
          </div>
        }
      />

      <PermissionCommandCenter
        permissions={permissions}
        roles={roles}
        rolePermissions={rolePermissions}
        canManage={canManage}
        isGlobalAdmin={isGlobalAdmin(ctx)}
        heldRoleIds={[...new Set(ctx.roleAssignments?.map(assignment => assignment.roleId))]}
      />
    </div>
  );
}
