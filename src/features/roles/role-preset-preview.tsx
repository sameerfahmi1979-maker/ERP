"use client";

import { useState } from "react";
import { ERPCombobox } from "@/components/erp/combobox";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { currentModulePreset, moduleAccessLevels, moduleAccessPreview, modulePresetLevels, type ModuleAccessRow } from "@/lib/rbac/module-access";
import type { PermissionDraft } from "./permission-draft";
import { permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";

type Props = {
  rows: readonly ModuleAccessRow[];
  draft: PermissionDraft;
  restriction?: string | null;
  isGlobalAdmin?: boolean;
  onStage?: (moduleCode: string, level: string, reviewed: boolean) => void;
};

/** Compare a single saved role. Only the normal reviewed permission draft can commit. */
export function RolePresetPreview({ rows, draft, onStage, restriction, isGlobalAdmin = false }: Props) {
  const [moduleCode, setModuleCode] = useState("");
  const [level, setLevel] = useState("");
  const [reviewedKey, setReviewedKey] = useState("");
  const modules = [...new Set(rows.map(row => row.module_code))].sort((a, b) =>
    permissionModuleLabel(a).localeCompare(permissionModuleLabel(b)));
  const selection = rows.filter(row => row.module_code === moduleCode);
  const comparison = selection.length && level ? moduleAccessPreview(level, selection, false, isGlobalAdmin) : null;
  const extra = comparison?.reviewItems.filter(item => !item.assigned) ?? [];
  // Do not carry consent across a module, level, draft or catalogue change.
  const reviewKey = extra.length ? JSON.stringify([moduleCode, level, isGlobalAdmin, selection, draft]) : "";
  const reviewed = !!reviewKey && reviewedKey === reviewKey;
  const preview = reviewed ? moduleAccessPreview(level, selection, true, isGlobalAdmin) : comparison;
  const existingEdits = preview?.items.some(item => typeof item.proposed === "boolean" && draft[item.id]) ||
    comparison?.reviewItems.some(item => draft[item.id]);
  const saved = selection.filter(row => row.assigned || row.inherited).length;
  const retained = selection.filter((row, i) => (row.assigned || row.inherited) && preview?.items[i].proposed === null);
  const choose = (id: string) => { setLevel(id); setReviewedKey(""); };
  const levelButton = ({ id, label }: { id: string; label: string }) => (
    <Button key={id} type="button" size="sm" disabled={!selection.length}
      aria-pressed={level === id} variant={level === id ? "default" : "outline"}
      onClick={() => choose(id)}>{label}</Button>
  );

  return <section aria-label="Module access" className="space-y-3 rounded-md border bg-card p-3 text-sm">
    <h3 className="font-semibold">Compare permission presets</h3>
    <p className="text-muted-foreground">
      Saving changes affects everyone assigned this role. Check each person’s company and branch in Users.
      {Object.keys(draft).length > 0 && " Unsaved edits are excluded from this comparison."}
    </p>
    <div className="flex flex-wrap items-center gap-3">
      <ERPCombobox ariaLabel="Module to compare" placeholder="Choose a module" className="w-full sm:w-72"
        value={moduleCode || null} options={modules.map(code => ({ value: code, label: permissionModuleLabel(code), code }))}
        onValueChange={value => { setModuleCode(String(value ?? "")); choose(""); }} />
      {selection.length > 0 && <span>Saved level · {currentModulePreset(selection, isGlobalAdmin)}</span>}
    </div>
    <div role="group" aria-label="Permission preset" className="flex flex-wrap gap-2">
      {modulePresetLevels.map(levelButton)}
    </div>
    <p className="text-muted-foreground">
      None removes routine rights only. Lowering a level keeps explicit Manager, Administrator and custom grants.
      Revoke them individually in Advanced permissions. Sensitive access, exports and approvals require separate decisions.
    </p>
    <details>
      <summary className="cursor-pointer font-medium">Individual actions and approvals</summary>
      <div className="mt-2 flex flex-wrap gap-2">
        {moduleAccessLevels.filter(item => item.id !== "none").map(levelButton)}
      </div>
    </details>
    {restriction && <p>{restriction}</p>}
    {preview && <>
      {preview.reason && <p className="font-medium">{preview.reason}</p>}
      {preview.scope && preview.scope !== "branch" && <p className="font-medium">
        Requires {preview.scope === "global" ? "Global System" : "company"} scope. Check each assignment before saving.
      </p>}
      {!preview.reason && extra.length > 0 && <div className="space-y-2 rounded-md bg-muted/40 p-3">
        <p>Review these additional rights before including them.</p>
        <ul className="list-disc ps-5">{extra.map(item => <li key={item.id} className="break-words">{item.label}</li>)}</ul>
        {onStage && !restriction && !existingEdits && <label className="flex items-center gap-2">
          <Checkbox checked={reviewed} onCheckedChange={value => setReviewedKey(value === true ? reviewKey : "")} />
          Include the additional rights I reviewed
        </label>}
      </div>}
      <div aria-live="polite" className="space-y-1">
        <p className="font-medium">
          {preview.counts.added} proposed additions · {preview.counts.removed} proposed removals · {preview.counts.unchanged} unchanged · {preview.counts.excluded} excluded
        </p>
        {!preview.reason && <p>Assigned in this module · {saved} now → {saved + preview.counts.added - preview.counts.removed} proposed.
          {retained.length > 0 && ` Outside this preset, ${retained.length} remain assigned.`}</p>}
      </div>
      {!!preview.dependencies.length && <p>Routine prerequisites included · {preview.dependencies.map(code =>
        selection.find(row => row.permission_code === code)?.permission_name ?? code).join(", ")}</p>}
      <ul className="max-h-64 divide-y overflow-auto rounded-md border" aria-label="Permission comparison">
        {preview.items.map((item, index) => (
          <li key={`${item.code}-${index}`} className="flex flex-wrap items-center justify-between gap-2 p-2">
            <span className="min-w-0 break-words">{item.label}
              <code className="block break-all text-xs text-muted-foreground">{item.code}</code>
            </span>
            <span className="text-xs">
              {selection[index].inherited ? "Inherited" : selection[index].assigned ? "Assigned" : "Unassigned"}
              <strong className="ms-2">{item.status}</strong>
            </span>
          </li>
        ))}
      </ul>
      {onStage && !restriction && !preview.reason && (existingEdits
        ? <p>Review or undo pending changes to these permissions before adding a preset.</p>
        : preview.changes.length > 0 && <Button type="button" variant="outline" onClick={() => {
          onStage(moduleCode, level, reviewed);
          setReviewedKey("");
        }}>
          {extra.length && !reviewed ? "Add standard rights to draft" : "Add to permission draft"}
        </Button>)}
    </>}
  </section>;
}
