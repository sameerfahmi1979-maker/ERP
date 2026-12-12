import { AdminReadDenied } from "@/server/reads/admin-read";

export function AdminReadError({ title, failure, retryHref }: {
  title: string;
  failure: AdminReadDenied | null;
  retryHref: string;
}) {
  const denied = failure instanceof AdminReadDenied;
  return <div role="alert" className="rounded-sm border border-destructive/50 bg-card p-5 space-y-2">
    <h2 className="font-semibold">{denied ? `Access denied — ${title}` : `${title} could not be loaded`}</h2>
    <p className="text-sm text-muted-foreground">
      {denied ? "Check your current role and scope with an administrator before retrying."
        : "The service did not return a complete result. Retry or contact support if this continues."}
    </p>
    <a href={retryHref} className="inline-flex min-h-11 items-center text-primary underline underline-offset-4">Try loading again</a>
  </div>;
}
