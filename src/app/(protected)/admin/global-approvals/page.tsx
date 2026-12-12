import { notFound } from "next/navigation";
import { ERPPageHeader } from "@/components/erp/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { canUseApplication } from "@/lib/rbac/scope";
import { getRenderAuthContext } from "@/server/reads/render-auth-context";
import ApprovalInbox, { canViewApprovalInbox } from "@/features/global-approvals/approval-inbox";
import DmsRecurringAuthorization from "@/features/global-approvals/dms-recurring-authorization";
import ApprovalBindings from "@/features/global-approvals/bindings";
import PolicyEditor from "@/features/global-approvals/policy-editor";
import { ApprovalSimulator } from "@/features/global-approvals/simulator";
import { getGlobalApprovalSettings } from "@/server/actions/global-approvals/policies";
import { approvalActions } from "@/lib/global-approvals/registry";

export default async function GlobalApprovalsPage() {
  const ctx = await getRenderAuthContext();
  const administrator = ctx.roleAssignments?.some(a => a.roleCode === "system_admin" &&
    Number.isSafeInteger(a.roleId) && a.roleId > 0 &&
    a.ownerCompanyId === null && a.branchId === null);
  if (!canUseApplication(ctx) || (!administrator && !canViewApprovalInbox(ctx))) notFound();
  const settings = administrator ? await getGlobalApprovalSettings() : null;
  const current = settings?.policies.filter(p => p.status === "published").length;
  return <div className="space-y-5 min-w-0">
    <ERPPageHeader title="Global Approval Center" description="Review assigned work and follow each decision through to completion." />
    {administrator && !settings && <p role="alert" className="rounded-md border p-3 text-sm">
      Policy settings are unavailable. Check the current release and your access. Existing workflows remain in effect.
    </p>}
    {!settings ? <ApprovalInbox /> : <Tabs defaultValue="inbox" className="min-w-0 gap-5">
      <div className="overflow-x-auto">
        <TabsList>
          <TabsTrigger value="inbox">My approvals</TabsTrigger>
          <TabsTrigger value="policies">Policies ({current} published)</TabsTrigger>
          <TabsTrigger value="dms-filing">DMS filing</TabsTrigger>
          <TabsTrigger value="bindings">Reviewer assignments</TabsTrigger>
          <TabsTrigger value="simulate">Simulator</TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="inbox"><ApprovalInbox /></TabsContent>
      <TabsContent value="policies" className="space-y-3">
        <p className="text-sm text-muted-foreground">Publishing a policy sets a review route. Each transaction still requires current permissions, eligible reviewers and an enabled workflow. Automatic DMS filing remains paused.</p>
        <PolicyEditor policies={settings.policies} roleOptions={settings.roleOptions}
          companyOptions={settings.companyOptions} branchOptions={settings.branchOptions}
          policyOwners={settings.policyOwners} ownDraftKeys={settings.ownDraftKeys}
          actionOptions={approvalActions.map(a => a.action)} canManage />
      </TabsContent>
      <TabsContent value="dms-filing">
        <DmsRecurringAuthorization companies={settings.companyOptions} branches={settings.branchOptions} />
      </TabsContent>
      <TabsContent value="bindings"><ApprovalBindings /></TabsContent>
      <TabsContent value="simulate"><ApprovalSimulator policies={settings.policies} /></TabsContent>
      <TabsContent value="history" className="overflow-x-auto">
        <h2 className="mb-3 text-lg font-semibold">Latest 100 policy changes</h2>
        {settings.history.length === 0 ? <p>No policy changes recorded.</p> :
          <table className="w-full text-left text-sm">
            <thead><tr className="border-b text-muted-foreground">
              {["Time (Dubai)", "Policy", "Version", "Action", "Administrator", "Reason"].map(t =>
                <th key={t} className="px-2 py-3 font-medium">{t}</th>)}
            </tr></thead>
            <tbody>{settings.history.map(e => <tr key={e.id} className="border-b align-top">
              <td className="p-2 whitespace-nowrap">{new Intl.DateTimeFormat("en-GB", {timeZone:"Asia/Dubai", dateStyle:"medium", timeStyle:"short"}).format(new Date(e.recorded_at))}</td>
              <td className="p-2 font-mono text-xs">{e.policy_id}</td><td className="p-2">{e.version}</td>
              <td className="p-2">{e.event}</td><td className="p-2">{e.actor}</td>
              <td className="p-2 break-words">{e.reason}</td>
            </tr>)}</tbody>
          </table>}
      </TabsContent>
    </Tabs>}
  </div>;
}
