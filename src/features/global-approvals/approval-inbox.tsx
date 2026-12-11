import { Suspense } from "react";
import { readScopeVersion } from "@/lib/reads/scope-version";
import { getRenderAuthContext } from "@/server/reads/render-auth-context";
import { readApprovalInbox } from "@/server/reads/global-approval-inbox";
import { ApprovalInboxTable, InboxRefresh } from "./approval-inbox-table";

export { canViewApprovalInbox } from "@/lib/global-approvals/inbox";

async function loadInbox() {
  try {
    const ctx = await getRenderAuthContext();
    const result = await readApprovalInbox(ctx);
    if (result && ctx.profile) {
      const identity = { authUserId: ctx.profile.auth_user_id, scopeVersion: readScopeVersion(ctx) };
      return { auth: ctx, identity, result };
    }
  } catch {
    // Never render source errors or a misleading empty inbox when authorization fails.
  }
  return null;
}

async function InboxResults() {
  const inbox = await loadInbox();
  if (inbox) return <ApprovalInboxTable key={inbox.identity.scopeVersion} {...inbox} />;
  return <div role="alert" className="space-y-2 text-sm">
    <p>Current approval access could not be verified. Refresh the inbox or sign in again.</p>
    <InboxRefresh />
  </div>;
}

export default function ApprovalInbox() {
  return <section aria-labelledby="my-approvals" className="space-y-3">
    <h2 id="my-approvals" className="text-lg font-semibold">My approvals</h2>
    <p className="text-sm text-muted-foreground">
      Review the evidence in the original workflow. Overdue items appear first. Deadlines never grant approval.
    </p>
    <Suspense fallback={<p role="status">Checking current assignments…</p>}><InboxResults /></Suspense>
  </section>;
}
