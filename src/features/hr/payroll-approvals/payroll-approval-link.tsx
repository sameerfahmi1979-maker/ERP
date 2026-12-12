import Link from "next/link";
import { payrollApprovalsPath } from "@/lib/hr/payroll/approval-contract";
import { listPayrollReviewScopes } from "@/server/actions/hr/payroll-approvals";

// Only the destination's authorized scopes establish access. A payroll run,
// report, or payment permission alone does not allow opening approvals.
export async function payrollApprovalLink(
  scope: { company_id: number; branch_id: number },
  month: string,
  version?: string,
) {
  const scopes = await listPayrollReviewScopes();
  const allowed = scopes?.some(item =>
    item.company_id === scope.company_id && item.branch_id === scope.branch_id &&
    (item.can_submit || item.can_approve));
  if (!allowed) return null;

  const query = new URLSearchParams({
    company: String(scope.company_id), branch: String(scope.branch_id), month,
  });
  if (version) query.set("version", version);
  return <Link className="text-sm font-medium text-primary underline underline-offset-2"
    prefetch={false} href={payrollApprovalsPath + "?" + query}>Open Payroll Approvals</Link>;
}
