"use client";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import type { ColumnDef } from "@tanstack/react-table";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";


import { Skeleton } from "@/components/ui/skeleton";
import { Lock, Shield, AlertTriangle } from "lucide-react";
import type { AuthContext } from "@/lib/rbac/check";
import { hasPermission } from "@/lib/rbac/scope";
import { hrReadIdentity } from "@/lib/reads/hr-read-identity";
import { getUserEffectiveAccess, type EffectivePermissionRow } from "@/server/actions/users/effective-access";
import { permissionModuleGroup, permissionModuleLabel, permissionScopeLabel } from "@/lib/rbac/permission-taxonomy";
import type { UserRoleAssignment } from "@/types/domain";
import { assignedLocation, sensitiveGrantLabel } from "./assignment-summary";

function canViewEffectiveAccess(ctx: AuthContext): boolean {
  return ["users.view", "permissions.view", "audit.view"].some(code => hasPermission(ctx, code));
}

type Props = {
  userProfileId: number;
  authContext: AuthContext;
  assignments?: readonly UserRoleAssignment[];
};
const EMPTY_PERMISSIONS: EffectivePermissionRow[] = [];

export function UserEffectiveAccessSection({ userProfileId, authContext, assignments = [] }: Props) {

  const allowed = canViewEffectiveAccess(authContext);
  const { data, isPending: loading, error: queryError } = useQuery({
    queryKey: ["user-effective-access", hrReadIdentity(authContext), userProfileId,
      assignments.map(a => [a.user_role_id, a.role_id, a.owner_company_id, a.branch_id])],
    enabled: allowed,
    queryFn: async () => {
      const result = await getUserEffectiveAccess(userProfileId);
      if (!result.success || !result.data || result.subject?.id !== userProfileId) throw new Error(result.error ?? "Failed to load effective access");
      return result;
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const permissions = allowed && !queryError && data?.subject?.active === true
    ? data.data ?? EMPTY_PERMISSIONS : EMPTY_PERMISSIONS;
  const error = queryError?.message;

  const active = !loading && !queryError && data?.subject?.active === true;
  const isGlobalAdmin = active && data?.subject?.globalAdmin === true;

  const uniqueRoles = useMemo(
    () => [...new Set(permissions.map((p) => p.source_role_code))],
    [permissions],
  );

  const moduleCount = new Set(permissions.map(p=>permissionModuleGroup(p.module_code ?? "other"))).size;
  const totalCount = permissions.length;
  function locationFor(p: EffectivePermissionRow) {
    const assignment = assignments.find(a => a.role_code === p.source_role_code && a.scope === p.scope_type &&
      a.owner_company_id === p.owner_company_id && a.branch_id === p.branch_id);
    return assignment ? assignedLocation(assignment) : permissionScopeLabel(p);
  }

  // Keep the role and both location IDs together, even for identically named branches.
  const sensitive = new Map<string, { row: EffectivePermissionRow; labels: Set<string> }>();
  for (const row of permissions) {
    const label = sensitiveGrantLabel(row.permission_code);
    if (!label) continue;
    const key = JSON.stringify([row.source_role_code, row.scope_type, row.owner_company_id, row.branch_id]);
    const group = sensitive.get(key) ?? { row, labels: new Set<string>() };
    group.labels.add(label);
    sensitive.set(key, group);
  }

  const columns: ColumnDef<EffectivePermissionRow>[] = [
{id:"permission",header:"Permission",size:300,accessorFn:p=>[p.permission_name,p.permission_code].filter(Boolean).join(" "),cell:({row})=><div><p className="font-medium">{row.original.permission_name ?? row.original.permission_code}</p><p className="text-xs text-muted-foreground">{row.original.permission_code}</p></div>},
{id:"module",header:"Module",accessorFn:p=>permissionModuleLabel(p.module_code ?? "other")},
{id:"role",header:"Source role",accessorFn:p=>p.source_role_name ?? p.source_role_code},
{id:"scope",header:"Where · Scope",accessorFn:locationFor},
{id:"basis",header:"Access from",accessorFn:p=>p.access_basis === "administrator_policy" ? "Administrator scope policy" : "Assigned role"}];

  if (!allowed) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
        <Lock className="h-4 w-4 shrink-0" />
        <span>Viewing effective access requires users.view, permissions.view, or audit.view.</span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {!queryError && data?.subject && !data.subject.active && <p role="status" className="text-sm text-warning">This account is restricted. Its assigned roles do not currently authorize application access.</p>}
      {/* Global admin banner */}
      {isGlobalAdmin && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
          <span>
            This user has <strong>Global System Administrator</strong> access across the ERP.
            Business approvals, locks and retention rules still apply. The table shows recorded role permissions.
          </span>
        </div>
      )}

      {sensitive.size > 0 && (
        <div role="note" className="text-sm rounded-md border bg-muted/30 p-3">
          <strong>Sensitive permissions</strong>
          <ul className="mt-1 space-y-1 wrap-anywhere">
            {Array.from(sensitive, ([key, { row, labels }]) => (
              <li key={key}>
                {locationFor(row)} · {row.source_role_name ?? row.source_role_code} · {[...labels].join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* Summary strip */}
      {!loading && !error && (
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
          <Shield className="h-4 w-4 shrink-0" />
          <span>
            <strong className="text-foreground">{totalCount}</strong> permission rows across{" "}
            <strong className="text-foreground">{moduleCount}</strong> modules from{" "}
            <strong className="text-foreground">{uniqueRoles.length}</strong> role
            {uniqueRoles.length !== 1 ? "s" : ""}
          </span>
        </div>
      )}

      {/* Loading */}
      {loading && (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="space-y-2">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ))}
        </div>
      )}

      {/* Error */}
      {error && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          Effective access could not be loaded. Reload this section to try again.
        </div>
      )}

      {!loading && !error && <ERPDataTable presentation="embedded" tableId={`user.access:${userProfileId}`} resultsLabel="Effective access" data={permissions} columns={columns} enableRowSelection={false}/>}
    </div>
  );
}
