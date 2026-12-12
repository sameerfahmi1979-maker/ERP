import type { ApprovalMode } from "./policy";

// Capability ceilings. Native validation and service authority are always required.
const review: readonly ApprovalMode[] = ["single", "multiple"];
const eligible: readonly ApprovalMode[] = [...review, "automatic", "exception_only"];
const actions = [
  "dms.document.file",
  "dms.document.renew",
  "dms.document.archive",
  "dms.document.dispose",
  "dms.profile.qualify",
  "dms.duplicate.resolve",
  "hr.leave.decide",
  "hr.attendance.decide",
  "hr.overtime.decide",
  "hr.offer.approve",
  "hr.employee.terminate",
  "hr.salary.change",
  "hr.payroll.approve",
  "hr.wps.release",
  "hr.settlement.release",
  "fleet.loan.approve",
  "fleet.dispatch.approve",
  "fleet.rental.approve",
  "workshop.estimate.approve",
  "workshop.job.release",
  "supply.stock.adjust",
  "supply.fuel.verify",
  "supply.purchase.commit",
  "finance.bank.verify",
  "admin.access.grant",
  "admin.policy.publish",
  "admin.master.change",
  "reports.email.send",
  "communications.email.send",
  "reports.export.release",
] as const;

export const approvalActions: readonly {
  action: string;
  module: string;
  modes: readonly ApprovalMode[];
}[] = actions.map(action => ({
  action,
  module: action.split(".")[0],
  modes: action === "dms.document.file" ? eligible : review,
}));

// Only an explicit registered action may opt in to unattended decisions.
export function approvalModeChoices(action: string | null): readonly ApprovalMode[] {
  return approvalActions.find(entry => entry.action === action)?.modes ?? review;
}
