/** A failed query is not an empty dataset. Never expose raw provider errors here. */
export function LoadError({ title, retryHref, denied = false }: { title: string; retryHref: string; denied?: boolean }) {
  return <div role="alert" className="rounded-sm border border-destructive/50 bg-card p-5 space-y-2">
    <h2 className="font-semibold">{denied ? `Access denied — ${title}` : `${title} could not be loaded`}</h2>
    <p className="text-sm text-muted-foreground">
      {denied
        ? "Ask your ERP administrator to check your permissions for this task, company and branch. Try again after access is confirmed."
        : "Try again. If the problem continues, contact support and tell them which page you were opening."}
    </p>
    <a href={retryHref} className="inline-flex min-h-11 items-center text-primary underline underline-offset-4">Try loading again</a>
  </div>;
}
