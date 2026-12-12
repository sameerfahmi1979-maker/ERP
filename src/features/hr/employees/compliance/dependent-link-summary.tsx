type LinkSummaryProps = {
  additions: readonly { document_no: string | null }[];
  removals: ReadonlySet<number>;
  existing: readonly { document_id: number; document_no: string | null }[];
};

/** Only display document numbers already visible in the current editor. */
export function DependentLinkSummary({ additions, removals, existing }: LinkSummaryProps) {
  if (!additions.length && !removals.size) return null;
  const numbers = new Map(existing.map(link => [link.document_id, link.document_no]));
  const added = additions.map(doc => doc.document_no?.trim() || "Number unavailable");
  const removed = Array.from(removals, id => numbers.get(id)?.trim() || "Number unavailable");
  const remaining = existing.filter(link => !removals.has(link.document_id)).length + added.length;
  return (
    <div role="status" aria-atomic="true" className="mt-2 rounded-md border bg-muted/30 p-3 text-sm wrap-anywhere">
      <p className="font-medium">Document links after saving ({remaining})</p>
      {added.length > 0 && <p>Link ({added.length}) — {added.join(", ")}</p>}
      {removed.length > 0 && (
        <>
          <p>Unlink ({removed.length}) — {removed.join(", ")}</p>
          <p className="text-xs text-muted-foreground">Unlinking keeps the original documents in DMS.</p>
        </>
      )}
    </div>
  );
}
