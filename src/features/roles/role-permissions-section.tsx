"use client";

import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { saveRolePermissionDraftChanges } from "@/server/actions/permissions";
import { Button } from "@/components/ui/button";
import { getRolePermissionsAction } from "@/server/actions/roles";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Lock } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { useWorkspaceFormDraft } from "@/hooks/use-workspace-form-draft";
import { parsePermissionDraft, type PermissionDraft } from "./permission-draft";
import { permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";
import { administratorScope } from "@/lib/rbac/administrator-policy";
import { permissionEditReason, requiresRecordedGrant } from "@/features/permissions/permission-access";
import { needsBusinessRole } from "@/features/permissions/operational-scope";
import { RolePresetPreview } from "./role-preset-preview";
import { bulkRoleRestriction, moduleAccessPreview } from "@/lib/rbac/module-access";

type Props = {
  roleCode?: string;
  authorityKey?: string;
  heldRoleIds?: readonly number[];
  roleId: number;
  isSystemRole: boolean;
  canManage: boolean;
  isGlobalAdmin: boolean;
  onDirtyChange?: (dirty: boolean) => void;
};

export function RolePermissionsSection({ roleId, roleCode = "", authorityKey, heldRoleIds = [], isSystemRole, canManage, isGlobalAdmin, onDirtyChange }: Props) {
  const router = useRouter();
  const canDraft = canManage && !administratorScope(roleCode) && (!isSystemRole || isGlobalAdmin);
  const { getDraftDefault, writeDraftField, clearDraft } = useWorkspaceFormDraft({
    formId: `role-permission-draft-${roleId}`, enabled: canDraft,
  });
  const [toggling, setToggling] = useState<number | null>(null);
  const [draft, setDraft] = useState<PermissionDraft>(() => parsePermissionDraft(getDraftDefault("permission_changes", "{}")));
  const [reviewing, setReviewing] = useState(false);
  const saving = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const dirty = Object.keys(draft).length > 0;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const { data, isFetching: isLoading, refetch, error } = useQuery({
    queryKey: ["role-permissions", authorityKey, roleId],
    queryFn: async () => {
      const result = await getRolePermissionsAction(roleId);
      if (!result.success || !result.data) throw new Error(result.error ?? "Failed to load role permissions");
      return result.data;
    },
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });

  const groups = data?.groups ?? [];
  const role = { id: roleId, role_code: data?.role_code ?? roleCode, is_system_role: data?.is_system_role ?? isSystemRole };
  const reserved = administratorScope(role.role_code);
  const canEdit = Boolean(canDraft && !reserved && !error && data?.can_manage &&
    (!role.is_system_role || data.is_global_admin));
  const access = { canManage: canEdit, isGlobalAdmin: isGlobalAdmin && !!data?.is_global_admin, heldRoleIds };
  const rows = groups.flatMap(group => group.permissions.map(permission => ({
    ...permission, module_code: group.module_code, moduleLabel: permissionModuleLabel(group.module_code),
    inherited: permission.inherited && (reserved !== "global" || !requiresRecordedGrant(permission)),
    lock: permissionEditReason(role, permission, permission.assigned, access),
  })));
  const byId = new Map(rows.map(row => [row.id, row]));
  const draftConflict = Object.entries(draft).some(([id, change]) => {
    const row = byId.get(Number(id));
    return !row || !!row.lock || row.assigned !== change.expectedAssigned;
  });
  const canReview = canEdit && !draftConflict && !saveError && !isLoading && toggling === null;
  const restriction = bulkRoleRestriction(role.role_code, role.is_system_role, access.isGlobalAdmin);
  const canStage = canReview && !restriction && !heldRoleIds.includes(roleId) && byId.size === rows.length;
  const updateDraft = (next: PermissionDraft) => {
    setReviewing(false);
    writeDraftField("permission_changes", JSON.stringify(next));
    setDraft(next);
  };

  const stageModule = (moduleCode: string, level: string) => {
    if (!canStage || saving.current) return;
    const preview = moduleAccessPreview(level, rows.filter(row => row.module_code === moduleCode));
    if (preview.reason || !preview.changes.length ||
        preview.items.some(item => typeof item.proposed === "boolean" && draft[item.id])) return;
    const next = { ...draft };
    for (const change of preview.changes) {
      const row = byId.get(change.id);
      if (!row || row.module_code !== moduleCode || row.lock !== null || row.inherited || !row.is_active ||
          row.assigned !== change.expectedAssigned || row.assigned === change.assigned ||
          !preview.items.some(item => item.id === row.id && item.proposed === change.assigned)) return;
      next[row.id] = { assigned: change.assigned, expectedAssigned: row.assigned };
    }
    updateDraft(next);
  };

  const handleToggle = (permId: number, originallyAssigned: boolean) => {
    if (!canEdit || byId.get(permId)?.lock !== null || toggling !== null || saveError) return;
    const next = { ...draft };
    const expectedAssigned = draft[permId]?.expectedAssigned ?? originallyAssigned;
    const assigned = !(draft[permId]?.assigned ?? originallyAssigned);
    if (assigned === expectedAssigned) delete next[permId]; else next[permId] = { assigned, expectedAssigned };
    updateDraft(next);
  };
  const handleApply = async () => {
    if (!canReview || saving.current || !reviewing || !Object.keys(draft).length) return;
    saving.current = true;
    setSaveError(null);
    setToggling(-1);
    try {
      const result = await saveRolePermissionDraftChanges(Object.entries(draft).map(([id,change]) => ({
        permissionId: Number(id), roleId, action: change.assigned ? "grant" : "revoke", expectedAssigned: change.expectedAssigned, permissionCode: "", permissionName: "", roleCode: role.role_code, roleName: "",
      })));

      if (result.success) {
        toast.success("Reviewed permission changes applied");
        clearDraft(); setDraft({}); setReviewing(false);
        router.refresh();
        await refetch();
      } else {
        setSaveError("Permission changes could not be applied. Your draft is retained. Reload the current permissions and review before retrying.");
        toast.error(result.error ?? "Failed to update permission");
      }
    } catch {
      setSaveError("The save could not be confirmed. Your draft is retained. Reload the current permissions and review before retrying.");
      toast.error("An unexpected error occurred");
    } finally {
      saving.current = false;
      setToggling(null);
    }
  };

  const totalAssigned = rows.filter(p => p.assigned || p.inherited).length;
  const totalPerms = groups.reduce((n, g) => n + g.permissions.length, 0);
  type PermissionRow = typeof rows[number];
  const columns: ColumnDef<PermissionRow>[] = [
    { id: "permission", header: "Permission", size: 300, accessorFn: p => `${p.permission_name} ${p.permission_code}`, cell: ({ row }) => <div><p className="font-medium">{row.original.permission_name}</p><p className="text-xs text-muted-foreground">{row.original.permission_code}</p></div> },
    { accessorKey: "moduleLabel", header: "Module" },
    { accessorKey: "description", header: "Description", size: 300 },
    { accessorKey: "action_code", header: "Action" },
    { id: "status", header: "Status", accessorFn: p => p.is_active ? "Active" : "Inactive" },
    {
      id: "actions", header: "Assigned / draft",
      accessorFn: p => p.inherited ? "Inherited" : (draft[p.id]?.assigned ?? p.assigned) ? "Assigned" : "Not assigned",
      cell: ({ row }) => {
        const p = row.original;
        const change = canEdit ? draft[p.id] : undefined;
        return <div className="flex items-center gap-2" title={p.lock ?? undefined}>
          <Checkbox aria-label={`Assign ${p.permission_name}`}
            checked={p.inherited || (change?.assigned ?? p.assigned)}
            disabled={!!p.lock || toggling !== null || !!saveError}
            onCheckedChange={() => handleToggle(p.id, p.assigned)} />
          {reserved && needsBusinessRole(p.permission_code) ? <Badge variant="outline">Business role required</Badge> :
            p.inherited && <Badge variant="outline">Inherited</Badge>}
          {change && <Badge variant="outline">Unsaved</Badge>}
        </div>;
      },
    },
  ];

  if (isLoading) {
    return (
      <div className="space-y-3 p-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {!error && <span>{totalAssigned} / {totalPerms} permissions assigned</span>}
        </div>
        <a
          href="/admin/permissions"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          <ExternalLink className="h-3 w-3" />
          Full Permissions Matrix
        </a>
      </div>

      {(reserved || (role.is_system_role && !access.isGlobalAdmin)) && (
        <div className="flex items-start gap-2 rounded-lg border bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{reserved ? "Administrator permissions are inherited from the scope policy and are read-only."
            : "Only global administrators can modify permissions for this system role."}</span>
        </div>
      )}

      {!error && !saveError && data && rows.length > 0 && (
        <RolePresetPreview rows={rows} draft={draft} restriction={restriction}
          onStage={canStage ? stageModule : undefined} />
      )}

      {/* Permission groups */}
      {canDraft && dirty && <div className="rounded-md border p-3 space-y-3">
        <p role="status">{Object.keys(draft).length} unsaved permission changes. Nothing is applied until you review and confirm.</p>
        {!error && draftConflict && <p>Some draft changes no longer match the current grants. Discard the draft and review the current permissions.</p>}
        {reviewing && !error && <ul className="list-disc pl-5">{Object.entries(draft).map(([id, change]) => {
          const row = byId.get(Number(id));
          return <li key={id}>{change.assigned ? "Grant" : "Revoke"}: {row?.permission_name ?? id}
            {row && <code className="ml-2 break-all text-xs text-muted-foreground">{row.permission_code}</code>}
          </li>;
        })}</ul>}
        <div className="flex gap-2"><Button type="button" variant="outline" disabled={toggling !== null} onClick={() => { clearDraft(); setDraft({}); setReviewing(false); }}>Discard changes</Button>
          {reviewing ? <Button type="button" disabled={!canReview} onClick={handleApply}>Apply reviewed changes</Button> : <Button type="button" disabled={!canReview} onClick={() => setReviewing(true)}>Review changes</Button>}
        </div>
      </div>}
      {(error || saveError) && <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
        <p>{saveError ?? "Role permissions could not be loaded. Reload to check the current grants."}</p>
        <Button type="button" variant="outline" disabled={toggling !== null} onClick={() => { setReviewing(false); void refetch().then(result => { if (!result.isError) setSaveError(null); }); }}>Reload permissions</Button>
      </div>}
      {!error && <ERPDataTable presentation="embedded" tableId={`role.permissions:${roleId}`} resultsLabel="Role permissions" data={rows} columns={columns} enableRowSelection={false}/>}
    </div>
  );
}
