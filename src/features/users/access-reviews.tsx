import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { AccessReviewForm } from "./access-review-form";

const id = z.number().int().positive().safe();
const reviews = z.array(z.object({
  id: z.uuid(), target: id, requester: id, role: z.string().nullable(),
  company: id.nullable(), branch: id.nullable(), sourceCompany: id.nullable(), sourceBranch: id.nullable(),
  submittedAt: z.iso.datetime({ offset: true }),
}));

function scope(company: number | null, branch: number | null) {
  if (company == null) return "Global System";
  return branch == null ? `Company #${company}, all branches` : `Company #${company}, branch #${branch}`;
}

/** The parent page verifies the live account and users.view. The RPC filters each
 * request against the current reviewer, subject and destination. */
export async function AccessReviews() {
  const result = await createClient().then(db => db.rpc("erp_pending_admin_access")).catch(() => null);
  const parsed = reviews.safeParse(result?.data);
  if (!result || result.error || !parsed.success) {
    return <p role="alert">Pending access reviews could not be verified. Refresh the Users page to retry.</p>;
  }
  if (!parsed.data.length) return null;
  return <section aria-label="Pending access requests" className="space-y-3 rounded-md border p-4">
    <h2 className="font-semibold">Pending access requests ({parsed.data.length})</h2>
    {parsed.data.map(row => <article key={row.id} id={"access-review-" + row.id}
      className="scroll-mt-24 space-y-2 border-t pt-3 text-sm target:ring-2 target:ring-primary">
      <p><strong>User #{row.target}</strong> · {row.role ? `Grant ${row.role}` : `Move from ${scope(row.sourceCompany, row.sourceBranch)}`} to {scope(row.company, row.branch)}</p>
      <p className="text-muted-foreground">Requested by user #{row.requester} · <time dateTime={row.submittedAt}>{new Date(row.submittedAt).toISOString().slice(0, 16).replace("T", " ")} UTC</time></p>
      <AccessReviewForm id={row.id} />
    </article>)}
  </section>;
}
