"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { EmbeddedListNavigation } from "@/components/erp/table/embedded-list-navigation";
import type { ColumnDef, PaginationState } from "@tanstack/react-table";
import { useWorkspace } from "@/hooks/use-workspace";
import { getRoleWithUsersAction, type AssignedUserRow } from "@/server/actions/roles";
import { AssignmentAccessPreview, useAssignmentPreview } from "@/features/users/assignment-access-preview";
import { sameRemovalTarget } from "@/features/users/assignment-summary";
import { removeRoleFromUser } from "@/server/actions/users";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, UserMinus, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";

const STATUS_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  active: "default",
  inactive: "outline",
  suspended: "destructive",
  terminated: "destructive",
};

type Props = {
  roleId: number;
  roleName: string;
  authorityKey: string;
};

export function RoleAssignedUsersSection({ roleId, roleName, authorityKey }: Props) {
  const router = useRouter();
  const { openTab } = useWorkspace();
  const [deassignTarget, setDeassignTarget] = useState<AssignedUserRow | null>(null);
  const [isDeassigning, setIsDeassigning] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize: 25 });
  const { pageIndex, pageSize } = pagination;

  const { data, isPending: isLoading, refetch, error } = useQuery({
    queryKey: ["role-assigned-users", authorityKey, roleId, pageIndex, pageSize, showInactive],
    queryFn: async () => {
      const result = await getRoleWithUsersAction(roleId, { page: pageIndex + 1, pageSize, includeInactive: showInactive });
      if (!result.success || !result.data) throw new Error(result.error ?? "Failed to load assigned users");
      return result.data;
    },
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  const load = () => refetch({ throwOnError: true });
  useEffect(() => { if (error) toast.error(error.message); }, [error]);
  const lastPageIndex = data ? Math.max(0, Math.ceil(data.totalCount / pageSize) - 1) : pageIndex;
  if (pageIndex > lastPageIndex) setPagination({ pageIndex: lastPageIndex, pageSize });

  const currentTarget = !error && deassignTarget && data?.assigned_users.find(row =>
    row.is_active && row.can_remove_assignment && row.user_profile_id === deassignTarget.user_profile_id &&
    sameRemovalTarget(deassignTarget, row));
  const removalAccess = useAssignmentPreview(currentTarget
    ? { kind: "revoke", user_profile_id: currentTarget.user_profile_id, user_role_id: currentTarget.user_role_id }
    : null, currentTarget || undefined, currentTarget ? JSON.stringify([authorityKey, roleId, currentTarget.assigned_at]) : undefined);
  const handleDeassign = async () => {
    if (!currentTarget || isDeassigning || !removalAccess.ready) return;
    setIsDeassigning(true);
    try {
      const result = await removeRoleFromUser({ user_role_id: currentTarget.user_role_id });
      if (result.success) {
        setDeassignTarget(null);
        toast.success(`Removed ${roleName} · ${currentTarget.scope_label}`);
        if (result.warning) toast.warning(result.warning);
        try { router.refresh(); await load(); }
        catch { toast.warning("Role removed. Reload the assigned users to see the change."); }
      } else {
        toast.error(result.error ?? "Failed to remove role");
      }
    } catch {
      toast.error("Role removal could not be confirmed.");
    } finally {
      setIsDeassigning(false);
    }
  };

  const handleOpenUser = (u: AssignedUserRow) => {
    openTab({
      route: `/admin/users/record/${u.user_profile_id}?mode=view`,
      title: u.full_name ?? u.user_code ?? `User ${u.user_profile_id}`,
      subtitle: u.user_code ?? undefined,
      tabKind: "record",
      entityType: "user",
      entityId: u.user_profile_id,
      formMode: "view",
      closable: true,
    });
  };

  const columns: ColumnDef<AssignedUserRow>[] = [
    {id:"user",accessorFn:u=>[u.full_name,u.display_name,u.user_code].filter(Boolean).join(" "),header:"User",enableHiding:false,cell:({row})=>{const u=row.original;return (<>
                    <div className="flex flex-col gap-0.5">
                      <span className="font-medium text-sm">{u.full_name ?? u.display_name ?? "User details unavailable"}</span>
                      {u.user_code && (
                        <span className="text-xs font-mono text-muted-foreground">{u.user_code}</span>
                      )}
                    </div>
                  </>);}},
    {accessorKey:"email",header:"Email",cell:({row})=>{const u=row.original;return (<>
                    {u.email ?? "—"}
                  </>);}},
    {accessorKey:"status",header:"Status",cell:({row})=>{const u=row.original;return (<>
                    {u.status ? (
                      <Badge
                        variant={STATUS_VARIANT[u.status] ?? "secondary"}
                        className="text-xs capitalize"
                      >
                        {u.status}
                      </Badge>
                    ) : "—"}
                  </>);}},
    {id: "assignment", header: "Assignment", accessorFn: row => row.is_active ? "Active" : "Inactive"},
    {accessorKey:"scope_label",header:"Scope",cell:({row})=>{const u=row.original;return (<>
                    <Badge variant="outline" className="text-xs">{u.scope_label}</Badge>
                  </>);}},
    {accessorKey:"assigned_at",header:"Assigned at",meta:{filter:{type:"date"}},cell:({row})=>{const u=row.original;return (<>
                    {u.assigned_at
                      ? new Date(u.assigned_at).toLocaleDateString("en-GB", {
                          day: "2-digit", month: "short", year: "numeric",
                        })
                      : "—"}
                  </>);}},
    {accessorKey:"assigned_by_name",header:"Assigned by",cell:({row})=>{const u=row.original;return (<>
                    {u.assigned_by_name ?? "—"}
                  </>);}},
    {id:"actions",header:"Actions",enableSorting:false,enableHiding:false,cell:({row})=>{const u=row.original;return (<>
                    <div className="flex items-center gap-1">
                      {u.can_open_user && <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0"
                        onClick={() => handleOpenUser(u)}
                        title="Open user record"
                        aria-label="Open user record"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>}
                      {u.is_active && u.can_remove_assignment && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                          onClick={() => setDeassignTarget(u)}
                          title="Remove role from user"
                          aria-label="Remove role from user"
                        >
                          <UserMinus className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </>);}},
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Users className="h-4 w-4" />
          {!error && data && <span>{data.totalCount} {showInactive ? "matching" : "active"} assignments</span>}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={showInactive} onChange={event => {
            setShowInactive(event.currentTarget.checked);
            setPagination(current => ({ ...current, pageIndex: 0 }));
          }} />
          Include inactive assignments
        </label>
      </div>

      {isLoading && <div role="status" className="space-y-2">
        <p className="text-sm text-muted-foreground">Loading role assignments…</p>
        <Skeleton className="h-10 w-full" />
      </div>}
      {error && <div role="alert" className="rounded border p-4">
        <p>{error.message}</p><Button variant="outline" onClick={() => void refetch()}>Try again</Button>
      </div>}
      {!error && data && pageIndex <= lastPageIndex && <>
        <ERPDataTable presentation="embedded" tableId={`role-users:${roleId}`} resultsLabel="Assigned users"
          data={data.assigned_users} columns={columns} serverPaged enableRowSelection={false} enableSorting={false}
          emptyMessage={`No matching assignments for ${roleName}.`} />
        <EmbeddedListNavigation label="Assigned users" total={data.totalCount} pagination={pagination} onPaginationChange={setPagination} />
      </>}


      <AlertDialog open={!!currentTarget} onOpenChange={(open) => !open && !isDeassigning && setDeassignTarget(null)}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Role Assignment?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove the <strong>{roleName}</strong> role from{" "}
              <strong>{currentTarget && (currentTarget.full_name ?? currentTarget.display_name ?? currentTarget.user_code)}</strong>{" "}
              in <strong>{currentTarget && currentTarget.scope_label}</strong>? Other assignments remain unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AssignmentAccessPreview preview={removalAccess} />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeassigning}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(event) => { event.preventDefault(); void handleDeassign(); }}
              disabled={isDeassigning || !removalAccess.ready}
            >
              {isDeassigning ? "Checking..." : "Remove Role"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
