"use client";

import { useState } from "react";
import { permissionPresets, previewPermissionPreset } from "@/lib/rbac/permission-preset-preview";
import { permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";

type Props = {
  rows: Parameters<typeof previewPermissionPreset>[1];
  dirty: boolean;
};

const selectClass = "mt-1 h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring";

/** Compare only saved grants. There is deliberately no draft or mutation callback. */
export function RolePresetPreview({ rows, dirty }: Props) {
  const [moduleCode, setModuleCode] = useState("");
  const [level, setLevel] = useState("");
  const modules = [...new Set(rows.map(row => row.module_code))];
  const selection = rows.filter(row => row.module_code === moduleCode);
  const preview = selection.length && level ? previewPermissionPreset(level, selection) : null;

  return <details className="rounded-md border bg-card p-3 text-sm">
    <summary className="cursor-pointer font-medium">Compare permission presets</summary>
    <div className="mt-3 space-y-3">
      <p className="text-muted-foreground">
        Preview a module against this role’s saved permissions. Your selections leave all grants and assignments unchanged.
        {dirty && " Unsaved edits are excluded."}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>Module to compare
          <select className={selectClass} value={moduleCode}
            onChange={event => { setModuleCode(event.target.value); setLevel(""); }}>
            <option value="">Select a module</option>
            {modules.map(code => <option key={code} value={code}>{permissionModuleLabel(code)}</option>)}
          </select>
        </label>
        <label>Permission preset
          <select className={selectClass} value={level} disabled={!selection.length}
            onChange={event => setLevel(event.target.value)}>
            <option value="">Select a preset</option>
            {permissionPresets.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          </select>
        </label>
      </div>
      {preview && <>
        <p aria-live="polite" className="font-medium">
          {preview.counts.added} proposed additions · {preview.counts.removed} proposed removals · {preview.counts.unchanged} unchanged · {preview.counts.excluded} excluded
        </p>
        <p className="text-muted-foreground">Sensitive and restricted permissions stay under separate controls. Check the user’s company and branch in Users.</p>
        <ul className="max-h-72 divide-y overflow-auto rounded-md border" aria-label="Permission comparison">
          {preview.items.map((item, index) => (
            <li key={`${item.code}-${index}`} className="flex flex-wrap items-center justify-between gap-2 p-2">
              <span className="min-w-0 break-words">{item.label}
                <code className="block break-all text-xs text-muted-foreground">{item.code}</code>
              </span>
              <span className="text-xs">
                {selection[index].inherited ? "Inherited" : selection[index].assigned ? "Assigned" : "Unassigned"}
                <strong className="ml-2">{item.status}</strong>
              </span>
            </li>
          ))}
        </ul>
      </>}
    </div>
  </details>;
}
