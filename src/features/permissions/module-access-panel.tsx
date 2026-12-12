"use client";

import { useState } from "react";
import { ERPCombobox } from "@/components/erp/combobox";
import { Button } from "@/components/ui/button";
import { administratorScope } from "@/lib/rbac/administrator-policy";
import { bulkRoleRestriction, currentModulePreset, moduleAccessLevels, moduleAccessPreview, modulePresetLevels } from "@/lib/rbac/module-access";
import { permissionModuleGroup, permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";
import type { Permission, Role } from "@/types/domain";
import { permissionEditReason, type PermissionEditor } from "./permission-access";

type Props = {
  roles: Role[];
  permissions: Permission[];
  saved: ReadonlyMap<string, boolean>;
  pending: ReadonlyMap<string, unknown>;
  access: PermissionEditor;
  onToggle: (role: Role, permission: Permission, assigned: boolean) => void;
  onDetail: (permission: Permission) => void;
};

export function ModuleAccessPanel({ roles, permissions, saved, pending, access, onToggle, onDetail }: Props) {
  const [roleId, setRoleId] = useState<number | null>(null);
  const [group, setGroup] = useState("");
  const [level, setLevel] = useState("");
  const role = roles.find(r => r.id === roleId);
  const groups = [...new Set(permissions.map(p => permissionModuleGroup(p.module_code)))].sort(
    (a, b) => permissionModuleLabel(a).localeCompare(permissionModuleLabel(b)));
  const selected = permissions.filter(p => permissionModuleGroup(p.module_code) === group);
  const rows = role ? selected.map(p => {
    const assigned = saved.get(p.id + ":" + role.id) === true;
    return { ...p, permission_name: p.display_name ?? p.permission_name, source_module_code: p.module_code,
      module_code: group, assigned, inherited: Boolean(administratorScope(role.role_code)),
      lock: permissionEditReason(role, p, assigned, access), pending: pending.has(p.id + ":" + role.id) };
  }) : [];
  const approvals = rows.filter(p => /(^|_)approv(e|al)$/.test(p.action_code));
  const preview = moduleAccessPreview(level, rows);
  const retained = rows.filter((row, index) => row.assigned && preview.items[index].proposed === null);
  const restriction = !role || !role.is_active ? "Select an active role." :
    !access.canManage ? "View only" :
    access.heldRoleIds.includes(role.id) ? "Use individual review for roles you hold." :
    bulkRoleRestriction(role.role_code, role.is_system_role, access.isGlobalAdmin);
  const overlap = rows.some((row,i) => row.pending && preview.items[i].proposed !== null);
  const overLimit = pending.size + preview.changes.length > 500;
  const canStage = role && !restriction && !overlap && !overLimit && !preview.reason && preview.changes.length > 0;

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
    {role && group && <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
        <h3 className="font-semibold">{permissionModuleLabel(group)} · Saved level: {currentModulePreset(rows)}</h3>
        <span className="text-sm text-muted-foreground">{rows.filter(r => r.assigned).length} of {rows.length} assigned · {rows.filter(r => r.pending).length} pending</span>
      </div>
      {restriction && <p role="status" className="text-sm font-medium">{restriction}</p>}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Access level">
        {modulePresetLevels.map(item => <Button key={item.id} type="button" size="sm"
          aria-pressed={level === item.id} variant={level === item.id ? "default" : "outline"}
          onClick={() => setLevel(item.id)}>{item.label}</Button>)}
      </div>
      <p className="text-sm text-muted-foreground">None removes standard rights only. Viewer includes standard reads. User adds create and edit. Manager and Admin require separate decisions for review and configuration rights.</p>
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
          <span>{p.pending ? "Pending change" : p.assigned ? "Assigned" : "Unassigned"}</span>
          {p.lock || restriction || p.administrator_scope !== "branch"
            ? <Button size="sm" variant="outline" onClick={() => onDetail(p)}>Inspect permission</Button>
            : <Button size="sm" variant="outline" disabled={!p.pending && pending.size >= 500}
                onClick={() => onToggle(role, p, p.assigned)}>{p.pending ? "Undo change" : p.assigned ? "Stage removal" : "Stage grant"}</Button>}
        </div>)}
      </div> : <>
        {level && <div className="space-y-3 rounded-md bg-muted/40 p-3 text-sm" aria-live="polite">
          {preview.reviewItems.length > 0 && <div className="space-y-2">
            <strong>Review separately before saving</strong>
            <p>Adding the standard rights to the draft leaves these permissions unchanged.</p>
            {preview.reviewItems.map(item => <button key={item.id} type="button"
              className="flex w-full flex-wrap justify-between gap-2 text-start text-primary hover:underline"
              onClick={() => onDetail(selected.find(permission => permission.id === item.id)!)}>
              <span>{item.label}</span>
              <span>{pending.has(item.id + ":" + role.id) ? "Pending change" : item.assigned ? "Assigned" : "Unassigned"}</span>
            </button>)}
          </div>}
          {preview.reason ? <p>{preview.reason}</p> : <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>{preview.counts.added} to add · {preview.counts.removed} to remove · {preview.counts.excluded} outside preset</strong>
              {canStage && <Button type="button" size="sm" onClick={() => {
                for (const change of preview.changes) {
                  const permission = selected.find(p => p.id === change.id)!;
                  onToggle(role, permission, change.expectedAssigned);
                }
                setLevel("");
              }}>{preview.reviewItems.length ? "Add standard rights to draft" : "Add to draft"}</Button>}
            </div>
            {overlap && <p>Review or undo pending changes for this module first.</p>}
            {overLimit && <p>Save the current draft before adding more than 500 changes.</p>}
            {retained.length > 0 && <details>
              <summary className="cursor-pointer font-medium">{retained.length} assigned outside this preset</summary>
              <ul>{retained.map(item => <li key={item.id} className="break-all">{item.permission_name} · {item.permission_code}{item.pending ? " · Pending change" : ""}</li>)}</ul>
            </details>}
            {preview.items.filter((item,i) => item.proposed !== null && item.proposed !== rows[i].assigned)
              .map(item => <div key={item.id} className="flex justify-between gap-3"><span>{item.label}</span>
                <span className="shrink-0 font-medium">{item.proposed ? "Grant" : "Remove"}</span></div>)}
          </>}
        </div>}
      </>}
      <details className="border-t pt-3 text-sm">
        <summary className="cursor-pointer font-medium">All rights and sensitive access ({rows.length})</summary>
        <div className="mt-2 max-h-80 divide-y overflow-auto">
          {rows.map(p => <button type="button" key={p.id} className="flex w-full flex-wrap items-center justify-between gap-2 p-2 text-start hover:bg-muted" onClick={() => onDetail(p)}>
            <span className="text-primary">{p.permission_name}<code className="block break-all text-xs text-muted-foreground">{p.permission_code}</code></span>
            <span>{p.pending ? "Pending change" : p.assigned ? "Assigned" : "Unassigned"}</span>
          </button>)}
        </div>
      </details>
    </>}
  </section>;
}
