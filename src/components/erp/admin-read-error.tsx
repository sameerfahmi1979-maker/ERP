import { AdminReadDenied } from "@/server/reads/admin-read";
import { LoadError } from "./load-error";

export function AdminReadError({ title, failure, retryHref }: {
  title: string;
  failure: AdminReadDenied | null;
  retryHref: string;
}) {
  return <LoadError title={title} retryHref={retryHref} denied={failure instanceof AdminReadDenied} />;
}
