"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { currentModulePreset, moduleAccessLevels, moduleAccessPreview, modulePresetLevels, type ModuleAccessRow } from "@/lib/rbac/module-access";
import type { PermissionDraft } from "./permission-draft";
import { permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";

type Props = {
  rows: readonly ModuleAccessRow[];
  draft: PermissionDraft;
  restriction?: string | null;
  onStage?: (moduleCode: string, level: string) => void;
};

const selectClass = "mt-1 h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring";

/** Compare saved grants only. Staging still requires the role's normal review and save. */
export function RolePresetPreview({ rows, draft, onStage, restriction }: Props) {
  const [moduleCode, setModuleCode] = useState("");
  const [level, setLevel] = useState("");
  const modules = [...new Set(rows.map(row => row.module_code))];
  const selection = rows.filter(row => row.module_code === moduleCode);
  const preview = selection.length && level ? moduleAccessPreview(level, selection) : null;
  const existingEdits = preview?.items.some(item => typeof item.proposed === "boolean" && draft[item.id]);

  return <details className="rounded-md border bg-card p-3 text-sm">
    <summary className="cursor-pointer font-medium">Compare permission presets</summary>
    <div className="mt-3 space-y-3">
      <p className="text-muted-foreground">
        Compare one module against this role’s saved permissions. Any saved change affects everyone assigned this role.
        {Object.keys(draft).length > 0 && " Unsaved edits are excluded."}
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
            {modulePresetLevels.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
            <optgroup label="Individual actions">
              {moduleAccessLevels.filter(item => item.id !== "none").map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
            </optgroup>
          </select>
        </label>
      </div>
      {selection.length > 0 && <p>Saved level: {currentModulePreset(selection)}</p>}
      {preview && <>
        <p aria-live="polite" className="font-medium">
          {preview.counts.added} proposed additions · {preview.counts.removed} proposed removals · {preview.counts.unchanged} unchanged · {preview.counts.excluded} excluded
        </p>
        <p className="text-muted-foreground">None removes standard rights only. User and Full Control cover standard view, create and edit permissions. Approval, sensitive access and restricted actions stay separate. Check each user’s company and branch in Users.</p>
        {preview.reviewItems.length > 0 && <p>
          Review these rights individually in the permission table. The preset leaves them unchanged.
          {preview.reviewItems.map(item => <code key={item.id} className="block break-all">{item.code}</code>)}
        </p>}
        {(restriction || preview.reason) && <p>{restriction || preview.reason}</p>}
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
        {onStage && !restriction && !preview.reason && preview.changes.length > 0 && (
          existingEdits
            ? <p>Review or revert the existing draft for this module before adding another preset.</p>
            : <Button type="button" variant="outline" onClick={() => onStage(moduleCode, level)}>
                {preview.reviewItems.length ? "Add standard rights to draft" : "Add to permission draft"}
              </Button>
        )}
      </>}
    </div>
  </details>;
}
