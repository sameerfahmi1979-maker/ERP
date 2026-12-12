import type { ApprovalConditions, ApprovalMode, ApprovalPolicyVersion } from "./policy";
import { approvalActions, filingRequirements } from "./registry";

export interface ApprovalPolicySupport {
  readonly kind: "native" | "central" | "hold" | "paused" | "unknown";
  readonly reason: string;
  readonly modes: readonly ApprovalMode[];
  readonly selectors: readonly (keyof ApprovalConditions)[];
  /** null allows a report code. Filing always requires the exact subtype. */
  readonly subtypes: readonly string[] | null;
  readonly risk: "critical" | "high" | null;
  readonly branchAllowed: boolean;
}

const nativeReasons: Readonly<Record<string, string>> = {
  "dms.document.renew": "DMS checks the current document and its replacement during renewal.",
  "dms.document.archive": "DMS applies the document lifecycle and retention checks during archiving.",
  "dms.document.dispose": "DMS controls disposal. The one-time test reset does not authorize ordinary disposal.",
  "dms.profile.qualify": "DMS checks the evidence for the exact profile version before qualification.",
  "dms.duplicate.resolve": "DMS reviewers resolve duplicate records against the original documents.",
  "hr.leave.decide": "HR uses the assigned leave workflow and checks sick leave exceptions.",
  "hr.attendance.decide": "HR checks the attendance record and the independent reviewer.",
  "hr.overtime.decide": "HR checks overtime against the employee and the assigned reviewer.",
  "hr.offer.approve": "Recruitment controls approval of the candidate’s offer.",
  "hr.employee.terminate": "HR controls the employee’s termination and exit process.",
  "hr.salary.change": "HR requires independent review of salary changes.",
  "hr.payroll.approve": "Payroll reviews the calculated run before treasury can release payment.",
  "fleet.loan.approve": "Fleet checks custody authority at both the source and destination.",
  "fleet.dispatch.approve": "Fleet checks dispatch authority and handover before releasing equipment.",
  "fleet.rental.approve": "Fleet controls the rental agreement and equipment handover.",
  "workshop.estimate.approve": "The workshop checks repair authority against the estimate.",
  "workshop.job.release": "The workshop controls release against the repair job.",
  "supply.stock.adjust": "Supply controls stock movements and records inventory receipts.",
  "supply.fuel.verify": "Supply verifies the fuel record against its source transaction.",
  "finance.bank.verify": "Finance controls verification of bank details.",
  "admin.policy.publish": "A different administrator must publish the exact draft.",
  "admin.master.change": "The relevant administration screen controls changes to master data.",
  "communications.email.send": "Communications controls delivery. Report email has a separate approval policy.",
  "reports.export.release": "Reports checks export permissions and data sensitivity before release.",
};

function unavailable(kind: Exclude<ApprovalPolicySupport["kind"], "central">, reason: string): ApprovalPolicySupport {
  return { kind, reason, modes: [], selectors: [], subtypes: [], risk: null, branchAllowed: false };
}

// The registry describes the resolver's ceiling, including historical and simulated
// routes. Only an actual transaction consumer can make a new policy publishable.
export function approvalPolicySupport(action: string | null): ApprovalPolicySupport {
  const entry = approvalActions.find(row => row.action === action);
  if (!entry) return unavailable("unknown", "Select a registered operation.");
  const modes = entry.modes.filter(mode => mode === "single" || mode === "multiple");
  switch (entry.adapter) {
    case "native":
      return unavailable("native", nativeReasons[entry.action] ?? "The module controls this operation.");
    case "hold":
      return unavailable("hold", "A purchase policy can put the order on hold. It cannot authorize a priced commitment.");
    case "filing":
      if (action === "dms.document.file") return {
        kind: "paused", modes: entry.modes.filter(mode => mode === "automatic" || mode === "exception_only"),
        branchAllowed: true, subtypes: ["EMIRATES_ID"], risk: null, selectors: ["revision", "documentFamily"],
        reason: "Unattended filing is paused. Saving or publishing a rule for an exact Emirates ID profile does not start filing. Officer review stays in DMS.",
      };
      break;
    case "access":
      if (action === "admin.access.grant") return {
        kind: "central", modes, branchAllowed: true, subtypes: ["role", "transfer"],
        risk: "high", selectors: ["risk", "revision"],
        reason: "The access workflow applies No Approval to eligible routine assignments within scope. Protected grants and transfers require independent review. Global System keeps its own controls.",
      };
      break;
    case "report":
      if (action === "reports.email.send") return {
        kind: "central", modes, branchAllowed: false, subtypes: null,
        risk: null, selectors: ["documentFamily", "revision"],
        reason: "Review applies to eligible normal-sensitivity reports for one company. Use the report code as the subtype.",
      };
      break;
    case "treasury":
      if (action === "hr.wps.release" || action === "hr.settlement.release") return {
        kind: "central", modes, branchAllowed: true,
        subtypes: action === "hr.wps.release" ? ["wps", "cheque", "zero"] : ["exit-bank-transfer", "exit-cheque"],
        risk: "critical", selectors: ["risk", "currency", "minAmountMinor", "maxAmountMinor", "revision"],
        reason: "An independent treasury reviewer must approve release. The policy applies only where treasury review is enabled for the branch.",
      };
  }
  return unavailable("unknown", "This operation has no verified policy workflow.");
}

export function supportsApprovalPolicy(action: string | null, mode: string): boolean {
  return approvalPolicySupport(action).modes.some(allowed => allowed === mode);
}

/** Apply to parsed new definitions only. History and revocation must remain accessible. */
export function approvalPolicyIssues(definition: ApprovalPolicyVersion): string[] {
  const { action, mode, companyId, branchId, inheritGlobal, subtype, conditions, fallback } = definition;
  const support = approvalPolicySupport(action);
  if (support.kind === "paused" && support.modes.includes(mode)) {
    const issues = filingRequirements(definition);
    if (definition.steps.length) issues.push("Keep officer approval in the DMS workflow.");
    if (mode === "automatic" && fallback !== undefined) issues.push("Remove the fallback route for Automatic Approval.");
    if (mode === "exception_only" && !fallback?.length) issues.push("Choose a reviewer for filing exceptions.");
    return issues;
  }
  if (support.kind !== "central") return [support.reason];
  const issues: string[] = [];
  if (!support.modes.includes(mode)) issues.push("Choose manual approval with one or more reviewers.");
  if (companyId === null || inheritGlobal) issues.push("Choose the company responsible for this operation.");
  if (branchId !== null && !support.branchAllowed) issues.push("Report email uses a company policy. Clear the branch.");
  if (fallback !== undefined) issues.push("This operation does not use a separate exception route.");
  if (subtype !== null && support.subtypes && !support.subtypes.includes(subtype)) {
    issues.push("Choose a supported subtype or leave it blank for all subtypes.");
  }
  if (Object.entries(conditions).some(([key, value]) =>
    value !== undefined && !support.selectors.some(selector => selector === key))) {
    issues.push("Remove conditions that this operation cannot verify.");
  }
  if (conditions.risk !== undefined && support.risk && conditions.risk !== support.risk) {
    issues.push(`This operation always uses ${support.risk} risk.`);
  }
  if (conditions.revision !== undefined && !/^[a-f0-9]{64}$/.test(conditions.revision)) {
    issues.push("Enter the exact revision using 64 lowercase hexadecimal characters or leave it blank.");
  }
  if (action === "reports.email.send" && subtype !== null && conditions.documentFamily !== undefined &&
      conditions.documentFamily !== subtype) {
    issues.push("The report subtype and document family must use the same report code.");
  }
  return issues;
}
