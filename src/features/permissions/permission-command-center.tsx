"use client";

import { administratorScope } from "@/lib/rbac/administrator-policy";
import { needsBusinessRole } from "./operational-scope";
import { matrixAssigned, permissionEditReason, requiresRecordedGrant, roleModuleRows, type PermissionEditor } from "./permission-access";
import { bulkRoleRestriction, routineDependencyChanges, type ModuleAccessChange } from "@/lib/rbac/module-access";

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
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import type { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { saveRolePermissionDraftChanges, type PermissionDraftChangeInput } from "@/server/actions/permissions";
import type { Permission, Role } from "@/types/domain";
import { AlertTriangle, Check, Lock, Search, Shield, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useWorkspaceFormDraft } from "@/hooks/use-workspace-form-draft";
import { useWorkspaceTabDirty } from "@/hooks/use-workspace-tab-dirty";
import { useWorkspaceContext } from "@/components/workspace/workspace-provider";
import { permissionModuleGroup, permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";
import { parseCommandCenterDraft, retainPendingPermissionChanges } from "./command-center-draft";
import { toast } from "sonner";
import { ModuleAccessPanel } from "./module-access-panel";
import { PermissionExplorer } from "./permission-explorer";
import { PermissionReviewSaveDialog } from "./permission-review-save-dialog";

// ── Draft change type (exported so review dialog can use it) ──────────────────

export type PermissionDraftChange = {
  permissionId: number;
  permissionCode: string;
  permissionName: string;
  roleId: number;
  roleCode: string;
  roleName: string;
  action: "grant" | "revoke";
  originalAssigned: boolean;
  roleIsSystem: boolean;
  permissionIsSystem: boolean;
  routineDependency?: true;
};

// ── Status helpers ────────────────────────────────────────────────────────────

type AssignmentStatus = "assigned" | "not_assigned" | "pending_grant" | "pending_revoke";

function getStatus(
  originalAssigned: boolean,
  draftChanges: Map<string, PermissionDraftChange>,
  permissionId: number,
  roleId: number,
): AssignmentStatus {
  const key = `${permissionId}:${roleId}`;
  const draft = draftChanges.get(key);
  if (draft) return draft.action === "grant" ? "pending_grant" : "pending_revoke";
  return originalAssigned ? "assigned" : "not_assigned";
}

function StatusBadge({ status }: { status: AssignmentStatus }) {
  const configs: Record<AssignmentStatus, { label: string; className: string }> = {
    assigned: { label: "Assigned", className: "bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-800" },
    not_assigned: { label: "Not Assigned", className: "bg-muted text-muted-foreground border-border" },
    pending_grant: { label: "Pending Grant", className: "bg-blue-100 text-blue-800 border-blue-300 dark:bg-blue-950 dark:text-blue-200 dark:border-blue-800" },
    pending_revoke: { label: "Pending Revoke", className: "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:border-amber-800" },
  };
  const c = configs[status];
  return (
    <Badge variant="outline" className={cn("text-xs font-medium whitespace-nowrap", c.className)}>
      {c.label}
    </Badge>
  );
}

// ── Module name map (shared) ──────────────────────────────────────────────────

function humanizeModule(code: string): string {
  return permissionModuleLabel(code);
}

// ── Role filter chips ─────────────────────────────────────────────────────────

type RoleFilter = "all" | "assigned" | "unassigned" | "pending";

const ROLE_FILTER_LABELS: Record<RoleFilter, string> = {
  all: "All Roles",
  assigned: "Assigned",
  unassigned: "Unassigned",
  pending: "Pending Changes",
};

// ── Stats bar ─────────────────────────────────────────────────────────────────

type StatsBarProps = {
  permissions: Permission[];
  roles: Role[];
  rolePermissions: Array<{ role_id: number; permission_id: number }>;
};

function StatsBar({ permissions, roles }: StatsBarProps) {
  const modulesCount = useMemo(
    () => new Set(permissions.map((p) => permissionModuleGroup(p.module_code))).size,
    [permissions],
  );
  const systemPermsCount = permissions.filter((p) => p.is_system_permission).length;

  const items = [
    { label: "Total Permissions", value: permissions.length },
    { label: "Modules", value: modulesCount },
    { label: "Roles", value: roles.length },
    { label: "System Permissions", value: systemPermsCount },
  ];

  return (
    <div className="flex items-center gap-6 flex-wrap">
      {items.map((item) => (
        <div key={item.label} className="flex items-center gap-2">
          <span className="text-2xl font-bold tabular-nums">{item.value}</span>
          <span className="text-sm text-muted-foreground">{item.label}</span>
        </div>
      ))}
    </div>
  );
}

// ── Selected Permission Summary ───────────────────────────────────────────────

type PermissionSummaryCardProps = {
  permission: Permission;
};

function PermissionSummaryCard({ permission }: PermissionSummaryCardProps) {
  return (
    <div className="p-4 border-b bg-muted/30">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1 flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-base font-semibold leading-tight">
              {permission.display_name ?? permission.permission_name}
            </h3>
            {permission.is_system_permission && (
              <Badge variant="outline" className="text-[10px] border-blue-300 text-blue-700 bg-blue-50 dark:border-blue-800 dark:text-blue-200 dark:bg-blue-950">
                <Lock className="h-2.5 w-2.5 mr-1" />
                System Permission
              </Badge>
            )}
          </div>
          <p className="text-xs font-mono text-muted-foreground">{permission.permission_code}</p>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mt-1">
            <span className="bg-muted px-1.5 py-0.5 rounded text-[11px]">
              {humanizeModule(permission.module_code)}
            </span>
            <span className="bg-muted px-1.5 py-0.5 rounded text-[11px]">
              {permission.action_code}
            </span>
          </div>
          {permission.description && (
            <p className="text-sm text-muted-foreground mt-2 leading-relaxed">
              {permission.description}
            </p>
          )}
          {requiresRecordedGrant(permission) && <p className="mt-2 text-sm">
            This permission requires an explicit grant. Check the business role and its assigned scope in Users.
          </p>}
          {permission.permission_code === "users.security.manage" && (
            <p className="text-xs mt-2">To open a user record, the operator also needs <code>users.view</code> in the relevant scope. Security actions require authority over all of the account’s assignments.</p>
          )}
          {permission.permission_code === "users.view" && (
            <p className="text-xs mt-2">Password resets and account security actions require a separate <code>users.security.manage</code> grant.</p>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Role Assignment Panel ─────────────────────────────────────────────────────

type RoleAssignmentPanelProps = {
  selectedPermission: Permission | null;
  roles: Role[];
  originalPermissions: Map<string, boolean>; // key: `${permissionId}:${roleId}`
  draftChanges: Map<string, PermissionDraftChange>;
  access: PermissionEditor;
  onToggle: (role: Role, permission: Permission, currentOriginalAssigned: boolean) => void;
};

function RoleAssignmentPanel({
  selectedPermission,
  roles,
  originalPermissions,
  draftChanges,
  access,
  onToggle,
}: RoleAssignmentPanelProps) {
  const [roleSearch, setRoleSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");

  const roleSearchLower = roleSearch.toLowerCase().trim();

  const filteredRoles = useMemo(() => {
    if (!selectedPermission) return [];
    return roles.filter((role) => {
      // Text search
      if (roleSearchLower) {
        const matches =
          role.role_name.toLowerCase().includes(roleSearchLower) ||
          role.role_code.toLowerCase().includes(roleSearchLower) ||
          (role.display_name ?? "").toLowerCase().includes(roleSearchLower) ||
          (role.description ?? "").toLowerCase().includes(roleSearchLower) ||
          (role.role_category ?? "").toLowerCase().includes(roleSearchLower);
        if (!matches) return false;
      }

      // Filter chip
      if (roleFilter === "all") return true;

      const key = `${selectedPermission.id}:${role.id}`;
      const originalAssigned = originalPermissions.get(key) ?? false;

      const status = getStatus(originalAssigned, draftChanges, selectedPermission.id, role.id);

      if (roleFilter === "assigned") return status === "assigned" || status === "pending_grant";
      if (roleFilter === "unassigned") return status === "not_assigned" || status === "pending_revoke";
      if (roleFilter === "pending") return draftChanges.has(key);
      return true;
    });
  }, [roles, selectedPermission, roleSearchLower, roleFilter, originalPermissions, draftChanges]);

  if (!selectedPermission) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 p-8 text-center">
        <div className="rounded-full bg-muted p-4">
          <Shield className="h-8 w-8 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground max-w-xs">
          Select a permission from the left panel to review and assign roles.
        </p>
      </div>
    );
  }

  const assignmentColumns: ColumnDef<Role>[] = [{id:"role",header:"Role",accessorFn:role=>[role.display_name,role.role_name,role.role_code].filter(Boolean).join(" "),enableHiding:false,cell:({row})=>{const role=row.original; return (<>
                      <div>
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-sm">{role.display_name ?? role.role_name}</span>
                          {!role.is_active && <Badge variant="outline">Inactive</Badge>}
                          {role.is_system_role && (
                            <Badge variant="outline" className="text-[10px] h-4 px-1 border-blue-300 text-blue-700 dark:border-blue-800 dark:text-blue-200">
                              System
                            </Badge>
                          )}
                        </div>
                        {role.description && (
                          <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">{role.description}</p>
                        )}
                      </div>
                    </>);}},{id:"type",header:"Type",accessorFn:role=>role.is_system_role?"System":"Custom",cell:({row})=>{const role=row.original; return (<>
                      <Badge
                        variant="outline"
                        className={cn(
                          "text-[10px]",
                          role.is_system_role
                            ? "border-blue-300 text-blue-700 dark:border-blue-800 dark:text-blue-200"
                            : "border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-200",
                        )}
                      >
                        {role.is_system_role ? "System" : "Custom"}
                      </Badge>
                    </>);}},{id:"status",header:"Status",accessorFn:role=>getStatus(originalPermissions.get(`${selectedPermission.id}:${role.id}`)??false,draftChanges,selectedPermission.id,role.id).replaceAll("_"," "),cell:({row})=>{const role=row.original;                 const key = `${selectedPermission.id}:${role.id}`;
                const originalAssigned = originalPermissions.get(key) ?? false;
                const status = getStatus(originalAssigned, draftChanges, selectedPermission.id, role.id);





return (<>
                      {administratorScope(role.role_code) && needsBusinessRole(selectedPermission.permission_code)
                        ? <Badge variant="outline">Business role required</Badge>
                        : <StatusBadge status={status} />}
                    </>);}},{id:"actions",header:"Assignment",enableSorting:false,enableHiding:false,cell:({row})=>{const role=row.original;                 const key = `${selectedPermission.id}:${role.id}`;
                const originalAssigned = originalPermissions.get(key) ?? false;
                const status = getStatus(originalAssigned, draftChanges, selectedPermission.id, role.id);
                const isPendingGrant = status === "pending_grant";
                const isPendingRevoke = status === "pending_revoke";
                const isCurrentlyOn = isPendingGrant || (status === "assigned");
                const reason = permissionEditReason(role, selectedPermission, originalAssigned, access);


return (<>
                      {reason && <span className="text-xs text-muted-foreground whitespace-normal">{reason}</span>}
                      <Switch
                        checked={isCurrentlyOn}
                        disabled={reason !== null}
                        onCheckedChange={() => onToggle(role, selectedPermission, originalAssigned)}
                        aria-label={
                          reason ? `${role.role_name} – ${selectedPermission.permission_name}. ${reason}` : isCurrentlyOn
                            ? `Revoke ${selectedPermission.permission_name} permission from ${role.role_name}`
                            : `Grant ${selectedPermission.permission_name} permission to ${role.role_name}`
                        }
                        className={cn(
                          status === "assigned" && "data-checked:bg-emerald-600",
                          isPendingGrant && "data-checked:bg-blue-600",
                          isPendingRevoke && "data-unchecked:bg-amber-200",
                        )}
                      />
                    </>);}}];

  const pendingForPermission = [...draftChanges.values()].filter(
    (c) => c.permissionId === selectedPermission.id,
  );

  return (
    <div className="flex flex-col h-full">
      {/* Selected permission summary */}
      <PermissionSummaryCard permission={selectedPermission} />
      {needsBusinessRole(selectedPermission.permission_code) && (
        <p className="border-b bg-muted/40 px-4 py-3 text-sm">
          This action requires a company or branch role outside the administrator roles. Check the role here and its assignment in Users.
        </p>
      )}

      {/* Role filter bar */}
      <div className="px-4 py-3 border-b space-y-2.5">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
            <Input
              placeholder="Filter roles..."
              value={roleSearch}
              onChange={(e) => setRoleSearch(e.target.value)}
              className="pl-8 h-8 text-sm"
              aria-label="Filter roles by name"
            />
            {roleSearch && (
              <button
                type="button"
                className="absolute right-2.5 top-2.5 text-muted-foreground hover:text-foreground"
                onClick={() => setRoleSearch("")}
                aria-label="Clear role filter"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          {(Object.entries(ROLE_FILTER_LABELS) as [RoleFilter, string][]).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={cn(
                "px-2.5 py-1 text-xs rounded-full border transition-colors",
                roleFilter === value
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-transparent text-muted-foreground border-muted-foreground/30 hover:border-muted-foreground/60",
              )}
              aria-pressed={roleFilter === value}
              onClick={() => setRoleFilter(value)}
            >
              {label}
              {value === "pending" && pendingForPermission.length > 0 && (
                <span className="ml-1 bg-primary-foreground/20 rounded-full px-1 tabular-nums">
                  {pendingForPermission.length}
                </span>
              )}
            </button>
          ))}
          {(roleFilter !== "all" || roleSearch) && (
            <button
              type="button"
              className="text-xs text-muted-foreground hover:text-foreground ml-1"
              onClick={() => { setRoleFilter("all"); setRoleSearch(""); }}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {/* System permission warning */}
      {selectedPermission.is_system_permission && (
        <div className="flex items-start gap-2 px-4 py-2.5 bg-amber-50 border-b border-amber-200 dark:bg-amber-950 dark:border-amber-800">
          <AlertTriangle className="h-3.5 w-3.5 text-amber-600 mt-0.5 shrink-0 dark:text-amber-300" />
          <p className="text-xs text-amber-800 dark:text-amber-200">
            This is a system permission. Changes may affect all users with the modified roles.
            System roles additionally require global admin access.
          </p>
        </div>
      )}

      {/* Role list */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {filteredRoles.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-32 gap-2 text-center px-4">
            <p className="text-sm text-muted-foreground">No roles match your filters.</p>
            {(roleFilter !== "all" || roleSearch) && (
              <button
                type="button"
                className="text-xs text-primary underline-offset-2 hover:underline"
                onClick={() => { setRoleFilter("all"); setRoleSearch(""); }}
              >
                Clear Role Filters
              </button>
            )}
          </div>
        ) : (
          <div className="min-w-[34rem]">
            <ERPDataTable presentation="embedded" tableId={`permission-roles:${selectedPermission.id}`} resultsLabel="Role assignments" data={filteredRoles} columns={assignmentColumns} enableRowSelection={false} enableGlobalFilter={false} />
          </div>
        )}
      </div>
    </div>
  );
}

// ── Pending Changes Bar ───────────────────────────────────────────────────────

type PendingBarProps = {
  draftChanges: Map<string, PermissionDraftChange>;
  onDiscard: () => void;
  onReviewSave: () => void;
};

function PendingChangesBar({ draftChanges, onDiscard, onReviewSave }: PendingBarProps) {
  const changes = [...draftChanges.values()];
  if (changes.length === 0) return null;

  const grantCount = changes.filter((c) => c.action === "grant").length;
  const revokeCount = changes.filter((c) => c.action === "revoke").length;

  return (
    <div className="sticky bottom-0 left-0 right-0 z-20 bg-card border-t shadow-[0_-4px_16px_-4px_rgba(0,0,0,0.1)]">
      <div className="flex items-center justify-between px-4 py-3 gap-4 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap text-sm">
          <span className="font-semibold tabular-nums">
            {changes.length} pending change{changes.length !== 1 ? "s" : ""}
          </span>
          <Separator orientation="vertical" className="h-4 hidden sm:block" />
          {grantCount > 0 && (
            <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-200">
              <Check className="h-3.5 w-3.5" />
              <span>{grantCount} grant{grantCount !== 1 ? "s" : ""}</span>
            </span>
          )}
          {revokeCount > 0 && (
            <span className="flex items-center gap-1 text-amber-700 dark:text-amber-200">
              <X className="h-3.5 w-3.5" />
              <span>{revokeCount} revoke{revokeCount !== 1 ? "s" : ""}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onDiscard} className="gap-1.5">
            <Trash2 className="h-3.5 w-3.5" />
            Discard Changes
          </Button>
          <Button size="sm" onClick={onReviewSave} className="gap-1.5">
            <Check className="h-3.5 w-3.5" />
            Review &amp; Save
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── Main Command Center ───────────────────────────────────────────────────────

type RolePermission = { role_id: number; permission_id: number };

type PermissionCommandCenterProps = {
  permissions: Permission[];
  roles: Role[];
  rolePermissions: RolePermission[];
  canManage: boolean;
  isGlobalAdmin: boolean;
  heldRoleIds: readonly number[];
};

export function PermissionCommandCenter({
  permissions,
  roles,
  rolePermissions,
  canManage,
  isGlobalAdmin,
  heldRoleIds,
}: PermissionCommandCenterProps) {
  const access = useMemo(() => ({ canManage, isGlobalAdmin, heldRoleIds }), [canManage, isGlobalAdmin, heldRoleIds]);
  const router = useRouter();
  const savingRef = useRef(false);
  const { getDraftDefault, writeDraftField, clearDraft } = useWorkspaceFormDraft({
    formId: "permission-command-center", enabled: canManage, ownerRoute: "/admin/permissions",
  });
  const [advanced, setAdvanced] = useState(false);
  const [focusedRoleId, setFocusedRoleId] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selectedPermission = permissions.find(permission => permission.id === selectedId) ?? null;
  // Build the original assignment lookup map
  const originalPermissions = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const rp of rolePermissions) {
      map.set(`${rp.permission_id}:${rp.role_id}`, true);
    }
    for (const role of roles) {
      if (!administratorScope(role.role_code)) continue;
      for (const permission of permissions) {
        const key = `${permission.id}:${role.id}`;
        map.set(key, matrixAssigned(role, permission, map.has(key)));
      }
    }
    return map;
  }, [rolePermissions, roles, permissions]);

  const roleMap = useMemo(() => new Map(roles.map(role => [role.id, role])), [roles]);
  const focusedRole = focusedRoleId === null ? undefined : roleMap.get(focusedRoleId);
  const permissionMap = useMemo(() => new Map(permissions.map(permission => [permission.id, permission])), [permissions]);
  const canApply = useCallback((change: PermissionDraftChange) => {
    const role = roleMap.get(change.roleId);
    const permission = permissionMap.get(change.permissionId);
    return role && permission && role.role_code === change.roleCode && permission.permission_code === change.permissionCode &&
      !permissionEditReason(role, permission, change.originalAssigned, access);
  }, [roleMap, permissionMap, access]);

  const [draftChanges, setDraftChanges] = useState<Map<string, PermissionDraftChange>>(
    () => new Map([...retainPendingPermissionChanges(
      parseCommandCenterDraft(getDraftDefault("permission_changes", "[]")),
      originalPermissions,
    )].filter(([, change]) => canApply(change))),
  );
  const [showDiscardDialog, setShowDiscardDialog] = useState(false);
  const [showReviewDialog, setShowReviewDialog] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [failedKeys, setFailedKeys] = useState<Set<string>>(new Set());
  const workspace = useWorkspaceContext();
  const tabId = workspace?.state.tabs.find(tab => tab.route === "/admin/permissions")?.id;
  useWorkspaceTabDirty({ isDirty: draftChanges.size > 0, enabled: canManage && !!tabId, tabId });
  useEffect(() => {
    if (draftChanges.size) writeDraftField("permission_changes", JSON.stringify([...draftChanges.values()]));
    else clearDraft();
  }, [draftChanges, writeDraftField, clearDraft]);
  useEffect(() => {
    if (!draftChanges.size) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftChanges.size]);

  // Treat one proposal as a unit. Never invert a pending exception by replaying
  // per-cell toggles or stage a partial set if one of the rows became locked.
  function handleStage(role: Role, changes: ModuleAccessChange[], dependencies: readonly string[] = []) {
    if (savingRef.current || !changes.length) return;
    if (draftChanges.size + changes.length > 500) {
      toast.error("Save or reduce the current draft before adding more than 500 changes.");
      return;
    }
    const next = new Map(draftChanges);
    const failures = new Set(failedKeys);
    for (const change of changes) {
      const permission = permissionMap.get(change.id);
      const key = `${change.id}:${role.id}`;
      const originalAssigned = originalPermissions.get(key) ?? false;
      if (!permission || next.has(key) || originalAssigned !== change.expectedAssigned ||
          change.assigned === originalAssigned || permissionEditReason(role, permission, originalAssigned, access)) {
        toast.error("A required permission is locked or has changed. Review pending grants and removals first.");
        return;
      }
      next.set(key, {
        permissionId: permission.id, permissionCode: permission.permission_code,
        permissionName: permission.display_name ?? permission.permission_name,
        roleId: role.id, roleCode: role.role_code, roleName: role.display_name ?? role.role_name,
        action: change.assigned ? "grant" : "revoke", originalAssigned,
        roleIsSystem: role.is_system_role, permissionIsSystem: permission.is_system_permission ?? false,
        ...(dependencies.includes(permission.permission_code) ? { routineDependency: true } : {}),
      });
      failures.delete(key);
    }
    setDraftChanges(next);
    setFailedKeys(failures);
    if (dependencies.length) toast.info(`Added required access to the draft: ${dependencies.join(", ")}.`);
  }

  function handleToggle(role: Role, permission: Permission, originalAssigned: boolean) {
    if (savingRef.current || permissionEditReason(role, permission, originalAssigned, access)) return;
    const key = `${permission.id}:${role.id}`;
    const automatic = role.is_active && !bulkRoleRestriction(role.role_code, role.is_system_role, isGlobalAdmin);
    const rows = roleModuleRows(permissions, role, permissionModuleGroup(permission.module_code), originalPermissions, draftChanges, access);
    if (draftChanges.has(key)) {
      const next = new Map(draftChanges);
      next.delete(key);
      if (automatic) {
        // Recompute only the pending requests on this role and module. Never
        // prune an existing grant or an explicitly staged exception.
        const requests = rows.flatMap(row => {
          const draft = next.get(`${row.id}:${role.id}`);
          return !draft || draft.routineDependency ? [] :
            [{ id: row.id, assigned: draft.action === "grant", expectedAssigned: row.assigned }];
        });
        const remaining = routineDependencyChanges(rows, requests, isGlobalAdmin);
        if (remaining.dependencies.includes(permission.permission_code)) {
          toast.error("Another pending grant requires this access. Undo that grant first.");
          return;
        }
        if (!remaining.reason) for (const row of rows) {
          const rowKey = `${row.id}:${role.id}`;
          if (next.get(rowKey)?.routineDependency && !remaining.dependencies.includes(row.permission_code)) next.delete(rowKey);
        }
      }
      setDraftChanges(next);
      setFailedKeys(previous => { const remaining = new Set(previous); remaining.delete(key); return remaining; });
      return;
    }
    const change = { id: permission.id, assigned: !originalAssigned, expectedAssigned: originalAssigned };
    if (originalAssigned || !automatic) {
      handleStage(role, [change]);
      return;
    }
    const proposal = routineDependencyChanges(rows.map(row => ({ ...row, assigned: row.afterDraft })), [change], isGlobalAdmin);
    if (proposal.reason) {
      toast.error(proposal.reason);
      return;
    }
    handleStage(role, proposal.changes, proposal.dependencies);
  }

  const handleDiscard = useCallback(() => {
    if (draftChanges.size > 0) {
      setShowDiscardDialog(true);
    }
  }, [draftChanges.size]);

  const confirmDiscard = useCallback(() => {
    if (savingRef.current) return;
    setDraftChanges(new Map());
    setFailedKeys(new Set());
    setShowDiscardDialog(false);
    toast.info("All pending changes discarded.");
  }, []);

  const handleSave = useCallback(async () => {
    if (!canManage || savingRef.current || draftChanges.size === 0) return;
    if ([...draftChanges.values()].some(change => !canApply(change))) {
      toast.error("A role or permission has changed. Reload and review your draft before saving.");
      return;
    }
    // Recheck the combined draft after individual edits or workspace restore.
    // Never add a previously unreviewed prerequisite during the save itself.
    const checked = new Set<string>();
    for (const change of draftChanges.values()) {
      if (change.action !== "grant") continue;
      const role = roleMap.get(change.roleId)!;
      const group = permissionModuleGroup(permissionMap.get(change.permissionId)!.module_code);
      const key = `${role.id}:${group}`;
      if (checked.has(key) || bulkRoleRestriction(role.role_code, role.is_system_role, isGlobalAdmin)) continue;
      checked.add(key);
      const rows = roleModuleRows(permissions, role, group, originalPermissions, draftChanges, access);
      const requested = rows.filter(row => row.pending).map(row => ({
        id: row.id, assigned: row.afterDraft, expectedAssigned: row.assigned,
      }));
      const verified = routineDependencyChanges(rows, requested, isGlobalAdmin);
      if (verified.reason || verified.changes.length !== requested.length) {
        toast.error(verified.reason ?? `Review required access for ${role.role_name}: ${verified.dependencies.join(", ")}.`);
        return;
      }
    }
    savingRef.current = true;
    setIsSaving(true);

    const inputs: PermissionDraftChangeInput[] = [...draftChanges.values()].map((c) => ({
      permissionId: c.permissionId,
      permissionCode: c.permissionCode,
      permissionName: c.permissionName,
      roleId: c.roleId,
      roleCode: c.roleCode,
      roleName: c.roleName,
      action: c.action,
      expectedAssigned: c.originalAssigned,
    }));

    try {
      const result = await saveRolePermissionDraftChanges(inputs);

      if (result.error && result.results.length === 0) {
        toast.error(result.error);
        return;
      }

      const failed = result.results.filter((r) => !r.success);
      const succeeded = result.results.filter((r) => r.success);

      // Remove succeeded changes from draft
      setDraftChanges((prev) => {
        const next = new Map(prev);
        for (const r of succeeded) {
          next.delete(`${r.permissionId}:${r.roleId}`);
        }
        return next;
      });

      // Track failed keys
      if (failed.length > 0) {
        setFailedKeys(new Set(failed.map((r) => `${r.permissionId}:${r.roleId}`)));
        toast.error(
          result.error ?? `${failed.length} change${failed.length !== 1 ? "s" : ""} could not be saved. Review the failed items and try again.`,
        );
      }

      if (succeeded.length > 0) {
        let refreshFailed = result.refreshFailed;
        try { router.refresh(); } catch { refreshFailed = true; }
        if (refreshFailed) toast.warning("Permission changes saved. Reload to see current role access.");
        else toast.success(`${succeeded.length} permission change${succeeded.length !== 1 ? "s" : ""} saved successfully.`);
      }

      if (failed.length === 0) {
        setShowReviewDialog(false);
      }
    } catch {
      toast.error("The save could not be confirmed. Reload and review current grants before retrying.");
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [draftChanges, canManage, canApply, router, roleMap, permissionMap, isGlobalAdmin, permissions, originalPermissions, access]);

  const changesList = [...draftChanges.values()];
  const hasDraft = changesList.length > 0;

  return (
    <div className="flex flex-col gap-4">
      {/* Stats bar */}
      <StatsBar permissions={permissions} roles={roles} rolePermissions={rolePermissions} />

      {/* Not-manage view-only banner */}
      {!canManage && (
        <div className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-4 py-2.5 dark:border-amber-800 dark:bg-amber-950">
          <Lock className="h-4 w-4 text-amber-600 shrink-0 dark:text-amber-300" />
          <p className="text-sm text-amber-800 dark:text-amber-200">
            You have view-only access. To change role permissions, you need{" "}
            <span className="font-mono text-xs bg-amber-100 px-1 rounded dark:bg-amber-950">roles.manage</span> at Global System scope.
          </p>
        </div>
      )}

      <div role="group" aria-label="Permission view" className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant={advanced ? "outline" : "default"} aria-pressed={!advanced}
          onClick={() => setAdvanced(false)}>Module access</Button>
        <Button type="button" size="sm" variant={advanced ? "default" : "outline"} aria-pressed={advanced}
          onClick={() => { setFocusedRoleId(null); setAdvanced(true); }}>Individual permissions</Button>
      </div>
      <fieldset hidden={advanced} disabled={isSaving} aria-busy={isSaving} className="min-w-0">
        <ModuleAccessPanel roles={roles} permissions={permissions} saved={originalPermissions}
          pending={draftChanges} access={access} onToggle={handleToggle} onStage={handleStage}
          onDetail={(p, role) => { setSelectedId(p.id); setFocusedRoleId(role?.id ?? null); setAdvanced(true); }} />
      </fieldset>
      {advanced && (
      <fieldset disabled={isSaving} aria-busy={isSaving}
        className={cn(
          "flex flex-col xl:flex-row gap-0 border rounded-lg overflow-hidden bg-card min-w-0",
          "xl:h-[calc(100vh-320px)] min-h-[500px]",
        )}
      >
        {/* LEFT — Permission Explorer */}
        <div className="w-full xl:w-[340px] shrink-0 border-b xl:border-b-0 xl:border-r flex flex-col h-80 xl:h-auto">
          <div className="px-3 py-3 border-b bg-muted/30">
            <h2 className="text-sm font-semibold">1. Find a Permission</h2>
          </div>
          <PermissionExplorer
            permissions={permissions}
            selectedPermission={selectedPermission}
            onSelect={permission => setSelectedId(permission.id)}
          />
        </div>

        {/* RIGHT — Role Assignment Panel */}
        <div className="flex-1 min-w-0 flex flex-col">
          <div className="px-4 py-3 border-b bg-muted/30 flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">2. Assign to Roles</h2>
            {hasDraft && (
              <Badge className="bg-blue-100 text-blue-800 border-blue-300 text-xs dark:bg-blue-950 dark:text-blue-200 dark:border-blue-800">
                {changesList.length} pending
              </Badge>
            )}
          </div>
          <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
            {focusedRole && <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm">
              <span>Checking {focusedRole.display_name ?? focusedRole.role_name} · {focusedRole.role_code}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => setFocusedRoleId(null)}>Show all roles</Button>
            </div>}
            <RoleAssignmentPanel
              key={focusedRole?.id ?? "all"}
              selectedPermission={selectedPermission}
              roles={focusedRole ? [focusedRole] : roles}
              originalPermissions={originalPermissions}
              draftChanges={draftChanges}
              access={access}
              onToggle={handleToggle}
            />
          </div>
        </div>
      </fieldset>

      )}
      {/* Pending Changes sticky bar */}
      {hasDraft && (
        <PendingChangesBar
          draftChanges={draftChanges}
          onDiscard={handleDiscard}
          onReviewSave={() => setShowReviewDialog(true)}
        />
      )}

      {/* Discard confirmation dialog */}
      <AlertDialog open={showDiscardDialog} onOpenChange={setShowDiscardDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard pending permission changes?</AlertDialogTitle>
            <AlertDialogDescription>
              Your unsaved permission grants and revokes ({changesList.length} change
              {changesList.length !== 1 ? "s" : ""}) will be lost. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Changes</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDiscard}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Discard Changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Review & Save dialog */}
      <PermissionReviewSaveDialog
        open={showReviewDialog}
        onOpenChange={setShowReviewDialog}
        changes={changesList}
        onConfirm={handleSave}
        isSaving={isSaving}
        failedKeys={failedKeys}
      />
    </div>
  );
}
