"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { permissionModuleLabel } from "@/lib/rbac/permission-taxonomy";
import {
  getAssignmentPreview,
  type AssignmentPreview,
  type AssignmentPreviewInput,
} from "@/server/actions/users/assignment-preview";
import { sensitiveGrantLabel } from "./assignment-summary";

type Scope = Pick<AssignmentPreview, "owner_company_id" | "branch_id">;
type PreviewResult = { data?: AssignmentPreview[]; error?: string };
const unavailable = "Access could not be verified. Check the selection and try again.";

// A response can unlock only the selection that requested it, even after A → B → A.
// Previews are local to this form and never stored with the user's draft.
export function useAssignmentPreview(input: AssignmentPreviewInput | null, removalScope?: Scope, revision?: string) {
  const [attempt, setAttempt] = useState(0);
  const serialized = input && JSON.stringify(input);
  const request = useMemo(() => serialized ? {
    input: JSON.parse(serialized) as AssignmentPreviewInput, attempt, revision,
    company: removalScope?.owner_company_id, branch: removalScope?.branch_id,
  } : null, [serialized, attempt, revision, removalScope?.owner_company_id, removalScope?.branch_id]);
  const [response, setResponse] = useState<PreviewResult & { request: typeof request }>();

  useEffect(() => {
    if (!request) return;
    let current = true;
    const change = request.input;
    async function load() {
      try {
        const { success, data, error } = await getAssignmentPreview(change);
        if (!current) return;
        const matches = data && (change.kind === "assign"
          ? data.length === change.branch_ids.length && data.every((row, i) =>
            row.owner_company_id === change.owner_company_id && row.branch_id === change.branch_ids[i])
          : data.length === 1 && (change.kind === "permit" ||
            (data[0].owner_company_id === request?.company && data[0].branch_id === request?.branch)));
        setResponse(success && matches ? { request, data } : { request, error: error || unavailable });
      } catch {
        if (current) setResponse({ request, error: unavailable });
      }
    }
    void load();
    return () => { current = false; };
  }, [request]);

  const result = request && response?.request === request ? response : undefined;
  return {
    enabled: !!request, removing: input?.kind === "revoke", ready: !!result?.data?.length, data: result?.data, error: result?.error,
    retry: () => setAttempt(value => value + 1),
  };
}

function PermissionChanges({ title, entries }: { title: string; entries: AssignmentPreview["added"] }) {
  const [expanded, setExpanded] = useState(false);
  if (!entries.length) return null;
  const labels = new Set(entries.map(entry => sensitiveGrantLabel(entry.permission_code)).filter(Boolean));
  return (
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-sm py-1 font-medium focus-visible:ring-2 focus-visible:ring-ring">
        {title} ({entries.length})
        {labels.size > 0 && <span className="text-warning"> · {[...labels].join(", ")}</span>}
      </summary>
      {expanded && <ul className="list-disc ps-5 text-xs">
        {entries.map(entry => (
          <li key={entry.permission_code}>
            {permissionModuleLabel(entry.module_code ?? "other")} · {entry.permission_name || entry.permission_code}
            {entry.permission_name && <span className="text-muted-foreground"> ({entry.permission_code})</span>}
          </li>
        ))}
      </ul>}
    </details>
  );
}

export function AssignmentAccessPreview({ preview, locations }: {
  preview: ReturnType<typeof useAssignmentPreview>;
  locations?: string[];
}) {
  if (!preview.enabled) return null;
  if (preview.error) return (
    <div role="alert" className="space-y-2 text-sm text-destructive">
      <p>{preview.error}</p>
      <Button type="button" variant="outline" size="sm" onClick={preview.retry}>Retry access preview</Button>
    </div>
  );
  if (!preview.ready) return <p aria-live="polite" className="text-sm text-muted-foreground">Checking effective access…</p>;
  return (
    <section aria-label="Effective access preview" className="min-w-0 space-y-2 rounded-md border p-3 text-sm wrap-anywhere">
      <strong>Effective access</strong>
      {!preview.data?.[0]?.active && (
        <p>Account access is restricted. {preview.removing
          ? "Removing this assignment prevents this role from taking effect when access is restored."
          : "The selected role applies only when the account is active and sign-in requirements are met."}</p>
      )}
      {preview.data?.map((row, index) => (
        <div className="border-t pt-2" key={row.branch_id ?? "all"}>
          {locations?.[index] && <p className="font-medium">{locations[index]}</p>}
          <p aria-live="polite">Before · {row.before} → After · {row.after} distinct role permissions</p>
          {(row.globalAdminBefore || row.globalAdminAfter) &&
            <p className="font-medium">Global administration · {row.globalAdminBefore ? "Yes" : "No"} → {row.globalAdminAfter ? "Yes" : "No"}</p>}
          {!row.added.length && !row.removed.length && <p>No change to the permission list.</p>}
          <PermissionChanges title={preview.removing ? "Role permissions before removal if active" : "Selected role when active"} entries={row.potential} />
          <PermissionChanges title="Added" entries={row.added} />
          <PermissionChanges title="Removed" entries={row.removed} />
          <PermissionChanges title="Also granted by another assignment" entries={row.retained} />
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        Counts include broader grants at this scope. Global administration is shown separately.
        Actions that require permissions together still need one qualifying assignment. Approval rules still apply.
      </p>
    </section>
  );
}
