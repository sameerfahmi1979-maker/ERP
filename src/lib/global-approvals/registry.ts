import type { ApprovalMode, ApprovalPolicyVersion } from "./policy";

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

export const unattendedFiling = (p: ApprovalPolicyVersion) => p.action === "dms.document.file" &&
  (p.mode === "automatic" || p.mode === "exception_only");

// Match dms_four_service_adapter and dms_four_global_filing_policy. Only the
// native authorization can establish that a well-formed hash is still current.
export function filingRequirements(p: ApprovalPolicyVersion) {
  const errors: string[] = [];
  if (!unattendedFiling(p)) return errors;
  if (p.subtype !== "EMIRATES_ID") {
    errors.push("Set the document type code to EMIRATES_ID or choose officer approval.");
  }
  if (!/^[a-f0-9]{64}$/.test(p.conditions.revision ?? "")) {
    errors.push("Enter the active AI Fill profile hash using exactly 64 lowercase hexadecimal characters (0–9, a–f).");
  }
  return errors;
}
