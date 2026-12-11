// Display guidance for the native T13–T18 scope checks. Never use this list to grant access.
const view = "hr.payroll.view";
const requirements = {
  runs: [
    ["Calculate payroll", view, "hr.payroll.run.manage"],
    ["Manage payroll rules", "hr.payroll.run.policy"],
  ],
  approvals: [
    ["Submit", view, "hr.payroll.run.submit"],
    ["Approve", view, "hr.payroll.run.approve"],
  ],
  settlement: [
    ["Issue WPS files", view, "hr.payroll.wps.issue"],
    ["Reconcile payments", view, "hr.payroll.payment.reconcile"],
  ],
  payslips: [["View payslips", view, "hr.payroll.payslip.view"]],
  exit: [
    ["Via end of service", view, "hr.exit.settlement.view", "hr.eos.view"],
    ["Via HR actions", view, "hr.exit.settlement.view", "hr.actions.view"],
  ],
  recoveries: [
    ["Review", "hr.recovery.review"],
    ["Manage rules", "hr.recovery.policy"],
    ["Accounts", view, "hr.recovery.accounts"],
  ],
} as const;

const dedicated = new Set<string>(Object.values(requirements).flat().flatMap(([, ...codes]) => codes));
// These shared permissions are also used by screens that accept administrative access.
for (const shared of [view, "hr.eos.view", "hr.actions.view"]) dedicated.delete(shared);

export function needsBusinessRole(code: string) {
  return dedicated.has(code);
}

export function OperationalScopeHelp({ area }: { area: keyof typeof requirements }) {
  return <section className="space-y-2 rounded-lg border bg-card p-4 text-sm">
    <h2 className="font-semibold">No eligible employer and branch</h2>
    <p>This workflow requires a business role for the employer or branch. Administrator access alone does not qualify.</p>
    <details>
      <summary className="cursor-pointer text-primary">Which permissions are required?</summary>
      <p className="my-2">Each row is one way to access this screen. All permissions in that row must cover the same branch.</p>
      <ul className="space-y-1">
        {requirements[area].map(([label, ...codes]) => <li key={label} className="flex flex-wrap items-center gap-2">
          <strong>{label}</strong>
          {codes.map(code => <code key={code} className="break-all rounded bg-muted px-1 text-xs">{code}</code>)}
        </li>)}
      </ul>
      <p className="mt-3">An authorized administrator can check the role in Administration → Permissions and its company or branch assignment in Users. Approval and payment checks still apply.</p>
    </details>
  </section>;
}
