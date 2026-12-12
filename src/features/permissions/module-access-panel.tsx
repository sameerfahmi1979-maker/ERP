"use client";

import { useState } from "react";
import { ERPCombobox } from "@/components/erp/combobox";
import { Button } from "@/components/ui/button";
import { bulkRoleRestriction, currentModulePreset, moduleAccessLevels, moduleAccessPreview, modulePresetLevels, type ModuleAccessChange } from "@/lib/rbac/module-access";
import { permissionModuleGroup, permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";
import type { Permission, Role } from "@/types/domain";
import { requiresRecordedGrant, roleModuleRows, type PermissionEditor } from "./permission-access";

type Props = {
  roles: Role[];
  permissions: Permission[];
  saved: ReadonlyMap<string, boolean>;
  pending: ReadonlyMap<string, { action: "grant" | "revoke" }>;
  access: PermissionEditor;
  onStage: (role: Role, changes: ModuleAccessChange[]) => void;
  onToggle: (role: Role, permission: Permission, assigned: boolean) => void;
  onDetail: (permission: Permission, role?: Role) => void;
};

export function ModuleAccessPanel({ roles, permissions, saved, pending, access, onStage, onToggle, onDetail }: Props) {
  const [roleId, setRoleId] = useState<number | null>(null);
  const [group, setGroup] = useState("");
  const [level, setLevel] = useState("");
  const role = roles.find(r => r.id === roleId);
  const groups = [...new Set(permissions.map(p => permissionModuleGroup(p.module_code)))].sort(
    (a, b) => permissionModuleLabel(a).localeCompare(permissionModuleLabel(b)));
  const rows = role ? roleModuleRows(permissions, role, group, saved, pending, access) : [];
  const drafted = rows.map(row => ({ ...row, assigned: row.afterDraft }));
  const assignedCount = rows.filter(row => row.assigned).length;
  const pendingCount = rows.filter(row => row.pending).length;
  const status = (p: typeof rows[number]) => p.pending
    ? p.afterDraft ? "Unassigned → Assigned" : "Assigned → Unassigned"
    : p.assigned ? "Assigned" : "Unassigned";
  const approvals = rows.filter(p => /(^|_)approv(e|al)$/.test(p.action_code));
  const standard = moduleAccessPreview(level, rows, false, access.isGlobalAdmin);
  const preview = standard.reviewItems.length ? moduleAccessPreview(level, rows, true, access.isGlobalAdmin) : standard;
  const retained = rows.filter((row, index) => row.afterDraft && preview.items[index].proposed === null);
  const restriction = !role || !role.is_active ? "Select an active role." :
    !access.canManage ? "View only" :
    access.heldRoleIds.includes(role.id) ? "Use individual review for roles you hold." :
    bulkRoleRestriction(role.role_code, role.is_system_role, access.isGlobalAdmin);
  const overlaps = (proposal: typeof preview) => rows.some((row,i) => row.pending && proposal.items[i].proposed !== null);
  const overLimit = (proposal: typeof preview) => pending.size + proposal.changes.length > 500;
  const canStage = (proposal: typeof preview) => !restriction && !overlaps(proposal) &&
    !overLimit(proposal) && !proposal.reason && proposal.changes.length > 0;
  const stage = (proposal: typeof preview) => {
    if (!role || !canStage(proposal)) return;
    onStage(role, proposal.changes);
    setLevel("");
  };
  const label = modulePresetLevels.find(option => option.id === level)?.label;

  return <section className="space-y-4 rounded-lg border bg-card p-4" aria-label="Module access">
    <div className="grid gap-4 md:grid-cols-2">
      <div className="space-y-2">
        <h2 className="text-sm font-semibold">Role</h2>
        <ERPCombobox ariaLabel="Choose role" placeholder="Choose a role" value={roleId}
          options={roles.map(r => ({value:r.id, label:r.display_name || r.role_name, code:r.role_code, disabled:!r.is_active}))}
          onValueChange={id => {setRoleId(id === null ? null : Number(id)); setLevel("");}} />
      </div>
      <div className="space-y-2">
        <h2 className="text-sm font-semibold">Module</h2>
        <ERPCombobox ariaLabel="Choose module" placeholder="Choose a module" value={group || null}
          options={groups.map(code => ({value:code,label:permissionModuleLabel(code)}))}
          onValueChange={code => {setGroup(String(code ?? "")); setLevel("");}} />
      </div>
    </div>
    <p className="text-sm text-muted-foreground">Changes affect everyone assigned this role. Set each person’s company and branch in Users.</p>
    <div className="space-y-1">
      <h2 className="text-sm font-semibold">Check a missing permission</h2>
      <ERPCombobox ariaLabel="Find a missing permission" value={null} showCode
        placeholder="Search all modules by name or permission code" searchPlaceholder="Enter a name or code"
        noResultsText="No matching permission. Check the code or contact a system administrator."
        options={permissions.map(p => ({
          value:p.id, label:p.display_name || p.permission_name, code:p.permission_code,
          description:permissionModuleLabel(p.module_code),
        }))}
        onValueChange={id => {
          const permission = permissions.find(p => p.id === Number(id));
          if (permission) onDetail(permission, role);
        }} />
    </div>
    {role && group && <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
        <h3 className="font-semibold">{permissionModuleLabel(group)} · Saved level: {currentModulePreset(rows, access.isGlobalAdmin)}</h3>
        <span className="text-sm text-muted-foreground">{assignedCount} of {rows.length} assigned · {pendingCount} pending</span>
      </div>
      {pendingCount > 0 && <p role="status" className="text-sm">Draft level: {currentModulePreset(drafted, access.isGlobalAdmin)} · {drafted.filter(r => r.assigned).length} of {rows.length} assigned after saving</p>}
      {restriction && <p role="status" className="text-sm font-medium">{restriction}</p>}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Access level">
        {modulePresetLevels.map(item => <Button key={item.id} type="button" size="sm"
          aria-pressed={level === item.id} variant={level === item.id ? "default" : "outline"}
          onClick={() => setLevel(item.id)}>{item.label}</Button>)}
      </div>
      <p className="text-sm text-muted-foreground">None removes standard rights only. Viewer can read. User adds routine work. Manager adds reviewed business actions. Administrator adds module settings. Sensitive access and independent approvals stay separate.</p>
      <details className="text-sm">
        <summary className="cursor-pointer font-medium">Individual actions and approvals</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          {moduleAccessLevels.filter(item => item.id !== "none").map(item => <Button key={item.id} type="button" size="sm"
            aria-pressed={level === item.id} variant={level === item.id ? "default" : "outline"}
            onClick={() => setLevel(item.id)}>{item.label}</Button>)}
        </div>
        <p className="mt-2 text-muted-foreground">Create and Edit each include View and replace the other standard level. Full Control combines available standard actions. Approval and sensitive rights stay separate.</p>
      </details>
      {level === "approve" ? <div className="space-y-2">
        <p className="text-sm">Select an approval separately. Workflow eligibility and independent review still apply.</p>
        {!approvals.length && <p className="text-sm text-muted-foreground">No approval rights are listed for this module.</p>}
        {approvals.map(p => <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-sm">
          <span>{p.permission_name}<code className="block break-all text-xs text-muted-foreground">{p.permission_code}</code></span>
          <span>{status(p)}</span>
          {p.lock || restriction || p.administrator_scope !== "branch"
            ? <Button type="button" size="sm" variant="outline" onClick={() => onDetail(p, role)}>Inspect permission</Button>
            : <Button size="sm" variant="outline" disabled={!p.pending && pending.size >= 500}
                onClick={() => onToggle(role, p, p.assigned)}>{p.pending ? "Undo change" : p.assigned ? "Stage removal" : "Stage grant"}</Button>}
        </div>)}
      </div> : <>
        {level && <div className="space-y-3 rounded-md bg-muted/40 p-3 text-sm" aria-live="polite">
          {preview.scope === "global" && <p className="font-medium">Global System scope. Confirm the global assignment in Users.</p>}
          {preview.scope === "company" && <p className="font-medium">Company scope. Confirm the company assignment in Users.</p>}
          {standard.reviewItems.length > 0 && <div className="space-y-2">
            <strong>Review separately before saving</strong>
            <p>Check these additional rights before adding {label}. Choose standard rights only to leave them unchanged.</p>
            {standard.reviewItems.map(item => <button key={item.id} type="button"
              className="flex w-full flex-wrap justify-between gap-2 text-start text-primary hover:underline"
              onClick={() => onDetail(rows.find(permission => permission.id === item.id)!, role)}>
              <span>{item.label}</span>
              <span>{status(rows.find(row => row.id === item.id)!)}</span>
            </button>)}
          </div>}
          {preview.reason ? <p>{preview.reason}</p> : <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>{preview.counts.added} to add · {preview.counts.removed} to remove · {preview.counts.excluded} outside preset</strong>
              {canStage(preview) && <Button type="button" size="sm" onClick={() => stage(preview)}>
                {standard.reviewItems.length ? `Add ${label} with reviewed rights` : "Add to draft"}
              </Button>}
            </div>
            {overlaps(preview) ? <p>Review or undo pending changes for this module first.</p> :
              <p>Assigned after this change: {drafted.filter(r => r.assigned).length + preview.counts.added - preview.counts.removed} of {rows.length}</p>}
            {overLimit(preview) && <p>Save the current draft before adding more than 500 changes.</p>}
            {!preview.changes.length && !overlaps(preview) && <p>No changes to the rights covered by this level.</p>}
            {preview.dependencies.length > 0 && <p>Required access included: {preview.dependencies.map(code =>
              rows.find(row => row.permission_code === code)?.permission_name ?? code).join(", ")}</p>}
            {retained.length > 0 && <p className="font-medium">
              {retained.length} assigned {retained.length === 1 ? "right stays" : "rights stay"} in place.
              {" "}None and lower levels keep explicit Manager, Administrator and custom grants.
              {" "}Revoke these individually under Advanced exceptions. Inherited rights stay protected.
            </p>}
            {retained.length > 0 && <details>
              <summary className="cursor-pointer font-medium">{retained.length} assigned outside this preset</summary>
              <ul>{retained.map(item => <li key={item.id} className="break-all">
                <button type="button" className="text-start text-primary hover:underline" onClick={() => onDetail(item, role)}>
                  {item.permission_name} · {item.permission_code}{item.pending ? " · Pending grant" : ""}
                </button>
              </li>)}</ul>
            </details>}
            {preview.items.filter((item,i) => item.proposed !== null && item.proposed !== rows[i].assigned)
              .map(item => <div key={item.id} className="flex flex-wrap justify-between gap-3"><span>{item.label}</span>
                <span className="font-medium">{item.proposed ? "Unassigned → Assigned" : "Assigned → Unassigned"}</span></div>)}
          </>}
          {standard.reviewItems.length > 0 && canStage(standard) && <div className="flex flex-wrap items-center gap-2 border-t pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => stage(standard)}>Add standard rights to draft</Button>
            <span>{standard.counts.added} to add · {standard.counts.removed} to remove</span>
          </div>}
        </div>}
      </>}
      <details className="border-t pt-3 text-sm">
        <summary className="cursor-pointer font-medium">Advanced exceptions and sensitive access ({rows.length})</summary>
        <p className="py-2 text-muted-foreground">Select a permission to review its role assignment. Confirm the same company and branch in Users.</p>
        <div className="mt-2 max-h-80 divide-y overflow-auto">
          {rows.map(p => <button type="button" key={p.id} className="flex w-full flex-wrap items-center justify-between gap-2 p-2 text-start hover:bg-muted" onClick={() => onDetail(p, role)}>
            <span className="text-primary">{p.permission_name}<code className="block break-all text-xs text-muted-foreground">{p.permission_code}</code></span>
            <span>{p.lock ?? (requiresRecordedGrant(p) ? "Explicit grant required" : "")}</span>
            <span>{status(p)}</span>
          </button>)}
        </div>
      </details>
    </>}
  </section>;
}
