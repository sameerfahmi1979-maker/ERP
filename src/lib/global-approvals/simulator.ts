import { z } from "zod";
import {
  compareInstant, resolveApprovalPolicy, validateApprovalPublication,
  type ApprovalMode, type ApprovalPolicyInput, type ApprovalPolicyResolution, type ApprovalPolicyVersion,
} from "./policy";
import { approvalAdapter, filingRequirements, unattendedFiling } from "./registry";
import { approvalPolicyIssues, approvalPolicySupport } from "./policy-support";

export function simulationNotice(action: string) {
  switch (approvalAdapter(action)) {
    case "native":
      return "The existing module workflow still decides this action. Global rules are shown for comparison only.";
    case "hold":
      return "Purchase commitments stay on hold. This comparison cannot authorize a priced commitment.";
    case "filing":
      return "Automatic filing remains paused. To compare a policy, enter the Emirates ID profile hash under optional facts. Only the document family and profile hash come from the filing service. Separate branch authority and current evidence are required.";
    case "access":
    case "treasury":
      return approvalPolicySupport(action).reason;
    case "report":
      return "The global route supports normal-sensitivity reports for one company. Recipient and attachment checks still apply.";
    default:
      return "The module must still verify scope and independent reviewers before acting.";
  }
}

export const coverageLabels = {
  required_gap: "Required route missing",
  optional_unmapped: "Optional · unmapped",
  overlap: "Overlapping workflows",
  no_steps: "No active steps",
  invalid_order: "Invalid first or last step",
  invalid_assignment: "Invalid assignee list",
  missing_role: "Reviewer lacks scoped role",
  reviewer_unavailable: "Reviewer lacks required access",
  configured: "Configured · check each record",
} as const;
const instant = z.iso.datetime({ offset: true }).refine(value =>
  Number.isFinite(Date.parse(value)) && !/\.\d{7}/.test(value));
const id = z.int().positive();
const count = z.int().nonnegative();
const coverage = z.strictObject({
  companyId: id, company: z.string().min(1), branchId: id.nullable(), branch: z.string().min(1).nullable(),
  type: z.string().min(1), required: z.boolean(), workflow: z.string().min(1).nullable(),
  status: z.enum(Object.keys(coverageLabels) as (keyof typeof coverageLabels)[]),
  stages: count.nullable(), votes: id.nullable(), pending: count, held: count,
});
export type CoverageRow = z.infer<typeof coverage>;
export const scopeKey = (row: CoverageRow) => row.companyId + "/" + (row.branchId ?? "-");
export const scopeLabel = (row: CoverageRow) => row.company + " / " + (row.branch ?? "No branch");

export const coverageSnapshot = z.strictObject({
  asOf: instant, typeCount: id, scopeCount: id, rows: z.array(coverage),
}).refine(({ rows, typeCount, scopeCount }) => {
  if (rows.length !== typeCount * scopeCount) return false;
  const companies = new Map<number, string>(), branches = new Map<number, number>();
  const types = new Map<string, boolean>(), scopes = new Map<string, string>(), keys = new Set<string>();
  for (const row of rows) {
    const key = scopeKey(row);
    if ((row.branchId === null) !== (row.branch === null) || row.held > row.pending
      || (companies.has(row.companyId) && companies.get(row.companyId) !== row.company)
      || (row.branchId !== null && branches.has(row.branchId) && branches.get(row.branchId) !== row.companyId)
      || (row.status !== "configured" && row.votes !== null)
      || (["required_gap", "optional_unmapped", "overlap"].includes(row.status)
        ? row.workflow !== null || row.stages !== null : !row.workflow || row.stages === null)
      || (types.has(row.type) && types.get(row.type) !== row.required)
      || (scopes.has(key) && scopes.get(key) !== scopeLabel(row))
      || (row.status === "required_gap" && !row.required) || (row.status === "optional_unmapped" && row.required)
      || (row.status === "configured" && (!row.stages || !row.votes || row.votes < row.stages || !row.workflow))) return false;
    companies.set(row.companyId, row.company);
    if (row.branchId !== null) branches.set(row.branchId, row.companyId);
    types.set(row.type, row.required);
    scopes.set(key, scopeLabel(row));
    keys.add(JSON.stringify([key, row.type]));
  }
  return types.size === typeCount && scopes.size === scopeCount && keys.size === rows.length;
}, "Incomplete coverage matrix");
export type CoverageSnapshot = z.infer<typeof coverageSnapshot>;

const token = z.string().max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/);
export const scenarioSchema = z.strictObject({
  action: token, subtype: token.nullable(), draft: z.string().min(1).max(180).nullable(),
  at: instant, exception: z.boolean(), assumeReviewers: z.boolean(),
  facts: z.strictObject({
    risk: z.enum(["low", "medium", "high", "critical"]).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(), amountMinor: count.optional(),
    evidenceQuality: z.number().min(0).max(100).optional(), documentFamily: token.optional(),
    requesterRelationship: token.optional(), revision: token.optional(),
  }),
});
export type Scenario = z.infer<typeof scenarioSchema>;
type Action = { action: string; module: string; modes: readonly ApprovalMode[] };
export const draftKey = (p: ApprovalPolicyVersion) => p.policyId + ":" + p.version;

function describe(result: ApprovalPolicyResolution) {
  const policy = result.policy;
  const outcome = result.status !== "route" ? result.status + " · " + result.reason.replaceAll("_", " ")
    : !result.steps.length ? (policy?.mode === "exception_only" ? "Exception only · Automatic" : "Automatic")
    : (result.reason === "exception_route" ? "Exception review · " : "Manual · ")
      + result.steps.map(s => s.rule + " · role " + s.roleId).join(" → ");
  return policy ? outcome + " · " + policy.policyId + " v" + policy.version : outcome;
}

function quantity(n: number, unit: string) {
  return n + " " + unit + (n === 1 ? "" : "s");
}

function difference(current: ApprovalPolicyResolution, proposed: ApprovalPolicyResolution) {
  if (proposed.status !== "route") return "Route gap · " + proposed.reason.replaceAll("_", " ");
  const changes = [];
  if (!proposed.steps.length && (current.status !== "route" || current.steps.length)) changes.push("New automation");
  if (current.status !== "route") changes.push("Gap resolved in example");
  const delta = proposed.steps.length - current.steps.length;
  if (delta) changes.push(quantity(Math.abs(delta), "stage") + (delta > 0 ? " added" : " removed"));
  if (proposed.steps.some((s, i) => current.steps[i] && current.steps[i].rule !== s.rule)) changes.push("Voting rule changed");
  if (proposed.steps.some((s, i) => current.steps[i] && current.steps[i].roleId !== s.roleId)) changes.push("Reviewer role changed");
  return changes.join(" · ") || "Same decision route";
}

// The native filing service supplies only the type and the current profile hash.
// Extra example facts must never make a stricter rule disappear for automation.
function simulate(input: ApprovalPolicyInput): ApprovalPolicyResolution {
  const result = resolveApprovalPolicy(input);
  if (input.action !== "dms.document.file" || result.status !== "route" || result.steps.length) return result;
  const { policy } = result;
  if (!policy || !unattendedFiling(policy) || filingRequirements(policy).length) {
    return { status: "hold", reason: "unsupported_filing_policy", policy, steps: [] };
  }
  const { documentFamily, revision } = input.facts;
  const native = resolveApprovalPolicy({ ...input, facts: { documentFamily, revision } });
  if (native.status !== "route") return native;
  if (native.policy?.policyId !== policy.policyId || native.policy.version !== policy.version || native.steps.length) {
    return { status: "hold", reason: "native_filing_route_changed", policy, steps: [] };
  }
  return native;
}

/** A hypothetical comparison only. Never use these results to submit, decide or commit. */
export function compareRoutes(snapshot: CoverageSnapshot, policies: readonly ApprovalPolicyVersion[],
  actions: readonly Action[], example: Scenario) {
  const action = actions.find(a => a.action === example.action);
  if (!action) return { error: "The action is unavailable.", rows: [] };
  const drafts = policies.filter(p => p.status === "draft" && draftKey(p) === example.draft);
  const draft = drafts[0];
  if (example.draft && drafts.length !== 1) return { error: "The draft changed. Refresh the simulator.", rows: [] };
  const proposed = draft && { ...draft, status: "published" as const };
  if (proposed) {
    if (proposed.action !== example.action || (proposed.subtype && example.subtype && proposed.subtype !== example.subtype)) {
      return { error: "Choose a draft that applies to this action and subtype.", rows: [] };
    }
    const errors = validateApprovalPublication(proposed, policies, example.at);
    errors.push(...filingRequirements(proposed));
    if (approvalPolicySupport(action.action).kind === "central") errors.push(...approvalPolicyIssues(proposed));
    if (errors.length) return { error: errors.join(" · "), rows: [] };
    if (compareInstant(example.at, proposed.effectiveFrom) < 0
      || (proposed.effectiveUntil && compareInstant(example.at, proposed.effectiveUntil) >= 0)) {
      return { error: "Choose a time within the draft’s effective period.", rows: [] };
    }
  }
  const future = proposed ? [...policies.filter(p => p.policyId !== proposed.policyId), proposed] : policies;
  const dms = action.action === "dms.document.file";
  const adapter = approvalAdapter(action.action);
  const subjects = dms ? snapshot.rows.filter(row => !example.subtype || row.type === example.subtype)
    : [...new Map(snapshot.rows.map(row => [scopeKey(row), row])).values()].filter(row =>
      adapter === "report" ? row.branchId === null : adapter !== "treasury" || row.branchId !== null);
  if (!subjects.length) return { error: dms ? "The document type is unavailable." : "No applicable scope is available.", rows: [] };
  if (proposed && !subjects.some(row =>
    (proposed.companyId === null || proposed.companyId === row.companyId)
    && (proposed.branchId === null || proposed.branchId === row.branchId)
    && (!proposed.subtype || proposed.subtype === (dms ? row.type : example.subtype)))) {
    return { error: "The draft does not cover an available scope and subtype. Check the subtype or refresh the simulator.", rows: [] };
  }
  // A switch explicitly marks all listed roles as fictitious staffed roles.
  // No existing user, role membership or right to act is inferred.
  const eligibleRoleIds = example.assumeReviewers ?
    [...new Set(policies.flatMap(p => [...p.steps, ...(p.fallback ?? [])].map(s => s.roleId)))] : [];
  const rows = subjects.map(row => {
    const input = {
      companyId: row.companyId, branchId: row.branchId, module: action.module, action: action.action,
      registered: true, authorized: true, supportedModes: action.modes,
      allowAutomatic: !(dms && row.required) && action.modes.some(m => m === "automatic" || m === "exception_only"),
      at: example.at, subtype: dms ? row.type : example.subtype, exception: example.exception, eligibleRoleIds,
      facts: dms ? { ...example.facts, documentFamily: row.type } : example.facts,
    };
    const current = simulate({ ...input, policies });
    const next = proposed ? simulate({ ...input, policies: future }) : current;
    const native = coverageLabels[row.status] + (row.workflow ? " · " + row.workflow : "")
      + (row.votes && row.stages ? " · " + quantity(row.stages, "step") + ", " + quantity(row.votes, "vote") : "");
    const nativeDelta = dms && row.status === "configured" && row.stages && next.status === "route"
      ? next.steps.length - row.stages : 0;
    const nativeChange = nativeDelta ? " · " + quantity(Math.abs(nativeDelta), "step") + " " +
      (nativeDelta > 0 ? "more" : "fewer") + " than native" : "";
    return {
      scope: scopeLabel(row), subtype: input.subtype ?? "Any",
      native: dms ? native : null,
      pending: dms ? row.pending : null, current: describe(current), proposed: describe(next),
      change: difference(current, next) + nativeChange,
    };
  });
  return { error: null, rows };
}
