import type { ApprovalMode, ApprovalPolicyVersion } from "./policy";

// Capability ceilings. Native validation and service authority are always required.
const review: readonly ApprovalMode[] = ["single", "multiple"];
const eligible: readonly ApprovalMode[] = [...review, "automatic", "exception_only"];
// A consumer is a capability, never evidence of activation. The purchase
// guard can hold a line but has no priced commitment adapter.
type ApprovalAdapter = "native" | "hold" | "access" | "filing" | "treasury" | "report";
const actions = {
  "dms.document.file": "filing",
  "dms.document.renew": "native",
  "dms.document.archive": "native",
  "dms.document.dispose": "native",
  "dms.profile.qualify": "native",
  "dms.duplicate.resolve": "native",
  "hr.leave.decide": "native",
  "hr.attendance.decide": "native",
  "hr.overtime.decide": "native",
  "hr.offer.approve": "native",
  "hr.employee.terminate": "native",
  "hr.salary.change": "native",
  "hr.payroll.approve": "native",
  "hr.wps.release": "treasury",
  "hr.settlement.release": "treasury",
  "fleet.loan.approve": "native",
  "fleet.dispatch.approve": "native",
  "fleet.rental.approve": "native",
  "workshop.estimate.approve": "native",
  "workshop.job.release": "native",
  "supply.stock.adjust": "native",
  "supply.fuel.verify": "native",
  "supply.purchase.commit": "hold",
  "finance.bank.verify": "native",
  "admin.access.grant": "access",
  "admin.policy.publish": "native",
  "admin.master.change": "native",
  "reports.email.send": "report",
  "communications.email.send": "native",
  "reports.export.release": "native",
} as const satisfies Record<string, ApprovalAdapter>;

export const approvalActions: readonly {
  action: string;
  module: string;
  modes: readonly ApprovalMode[];
  adapter: ApprovalAdapter;
}[] = Object.entries(actions).map(([action, adapter]) => ({
  action, adapter,
  module: action.split(".")[0],
  modes: adapter === "filing" ? eligible : review,
}));

export function approvalAdapter(action: string | null) {
  return approvalActions.find(entry => entry.action === action)?.adapter;
}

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
  if (!p.companyId || !p.branchId || p.inheritGlobal) {
    errors.push("Select the exact filing company and branch.");
  }
  // Revision 3 supplies only these two selectors. Never remove an unsupported
  // condition silently or invent a risk score to qualify a case.
  if (Object.entries(p.conditions).some(([key, value]) => value !== undefined &&
      key !== "revision" && !(key === "documentFamily" && value === "EMIRATES_ID"))) {
    errors.push("Revision 3 can verify only the active profile hash and the EMIRATES_ID document family. Keep officer approval if other conditions are required.");
  }
  if (p.subtype !== "EMIRATES_ID") {
    errors.push("Set the document type code to EMIRATES_ID or choose officer approval.");
  }
  if (!/^[a-f0-9]{64}$/.test(p.conditions.revision ?? "")) {
    errors.push("Enter the active AI Fill profile hash using exactly 64 lowercase hexadecimal characters (0–9, a–f).");
  }
  return errors;
}
