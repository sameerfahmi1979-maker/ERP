import { z } from "zod";
import { approvalActions } from "./registry";

// Pure selection only. The adapter supplies authoritative facts, current scope checks,
// registered action capabilities and conflict-filtered role bindings under its lock.
// A route is neither permission to execute nor proof that anyone has voted.
const id = z.number().int().positive().safe();
const token = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/);
const moduleCode = z.string().max(80).regex(/^[a-z][a-z0-9_]*$/);
const actionCode = z.string().max(160).regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/);
const instant = z.iso.datetime({ offset: true }).refine(value =>
  Number.isFinite(Date.parse(value)) && !/\.\d{7}/.test(value), "Use a zoned timestamp with at most six fractional digits");

// PostgreSQL timestamps retain microseconds. Date.parse alone rounds the comparison
// down to milliseconds, which can route a request before a policy takes effect.
export function compareInstant(a: string, b: string) {
  const micros = (value: string) => Number((value.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0").slice(3));
  return Date.parse(a) - Date.parse(b) || micros(a) - micros(b);
}

const amount = z.number().int().nonnegative().safe();
const quality = z.number().min(0).max(100);
const mode = z.enum(["automatic", "single", "multiple", "exception_only"]);
const step = z.strictObject({ roleId: id, rule: z.enum(["one", "all"]) });
const selectors = {
  documentFamily: token.optional(),
  risk: z.enum(["low", "medium", "high", "critical"]).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  requesterRelationship: token.optional(),
  revision: token.optional(),
};
const factsSchema = z.strictObject({
  ...selectors, amountMinor: amount.optional(), evidenceQuality: quality.optional(),
});
const conditionsSchema = z.strictObject({
  ...selectors, minAmountMinor: amount.optional(), maxAmountMinor: amount.optional(),
  minEvidenceQuality: quality.optional(),
}).refine(c => (c.minAmountMinor === undefined && c.maxAmountMinor === undefined) || !!c.currency,
  "Amount limits require a currency")
  .refine(c => (c.minAmountMinor ?? 0) <= (c.maxAmountMinor ?? Infinity), "Reversed amount limits");

export const approvalPolicyVersionSchema = z.strictObject({
  policyId: token, version: id, status: z.enum(["draft", "published", "revoked"]),
  companyId: id.nullable(), branchId: id.nullable(), inheritGlobal: z.boolean(),
  module: moduleCode.nullable(), action: actionCode.nullable(), subtype: token.nullable(),
  mode, effectiveFrom: instant, effectiveUntil: instant.nullable(),
  conditions: conditionsSchema, steps: z.array(step).max(32), fallback: z.array(step).min(1).max(32).optional(),
}).superRefine((p, ctx) => {
  function issue(field: string, message: string) {
    ctx.addIssue({ code: "custom", path: [field], message });
  }
  if (p.branchId !== null && p.companyId === null) issue("branchId", "A branch requires a company");
  if (p.companyId !== null && p.inheritGlobal) issue("inheritGlobal", "Only global rules can be inherited");
  if (p.action && (!p.module || !p.action.startsWith(p.module + "."))) issue("action", "Action must belong to its module");
  if (p.subtype && !p.action) issue("subtype", "A subtype requires an action");
  if (p.effectiveUntil && compareInstant(p.effectiveUntil, p.effectiveFrom) <= 0) {
    issue("effectiveUntil", "The effective interval must be positive");
  }
  if (p.mode === "single" && (p.steps.length !== 1 || p.steps[0].rule !== "one")) {
    issue("steps", "Single approval requires one one-assigned step");
  }
  if (p.mode === "multiple" && p.steps.length < 2 && p.steps[0]?.rule !== "all") {
    issue("steps", "Multiple approvals require ordered stages or an all-assigned step");
  }
  if ((p.mode === "automatic" || p.mode === "exception_only") && p.steps.length) {
    issue("steps", "Automatic paths cannot contain human steps");
  }
  if (p.mode === "exception_only" && !p.fallback) issue("fallback", "A named exception route is required");
});

export type ApprovalMode = z.infer<typeof mode>;
export type ApprovalStep = z.infer<typeof step>;
export type ApprovalConditions = z.infer<typeof conditionsSchema>;
export type ApprovalFacts = z.infer<typeof factsSchema>;
export type ApprovalPolicyVersion = z.infer<typeof approvalPolicyVersionSchema>;

export interface ApprovalPolicyInput {
  action: string;
  module: string;
  subtype: string | null;
  companyId: number;
  branchId: number | null;
  at: string;
  policies: readonly ApprovalPolicyVersion[];
  registered: boolean;
  authorized: boolean;
  allowAutomatic: boolean;
  supportedModes?: readonly ApprovalMode[];
  facts: ApprovalFacts;
  /** At least one eligible principal for "one", all named principals for "all". */
  eligibleRoleIds: readonly number[];
  exception?: boolean;
}

export interface ApprovalPolicyResolution {
  status: "deny" | "hold" | "route";
  reason: string;
  policy: ApprovalPolicyVersion | null;
  steps: ApprovalStep[];
}

export function validateApprovalPolicyVersion(input: unknown): string[] {
  const result = approvalPolicyVersionSchema.safeParse(input);
  if (result.success) {
    const p = result.data;
    if (p.action && !approvalActions.some(a => a.action === p.action && a.modes.includes(p.mode))) {
      return ["No registered action supports this target and mode"];
    }
    return [];
  }
  return result.error.issues.map(i => `${i.path.join(".") || "policy"}: ${i.message}`);
}

function sameTarget(a: ApprovalPolicyVersion, b: ApprovalPolicyVersion) {
  return a.companyId === b.companyId && a.branchId === b.branchId && a.module === b.module
    && a.action === b.action && a.subtype === b.subtype;
}

const equalityKeys = Object.keys(selectors) as (keyof typeof selectors)[];
const endsBy = (p: ApprovalPolicyVersion, at: string) => p.effectiveUntil !== null && compareInstant(p.effectiveUntil, at) <= 0;

function overlaps(a: ApprovalPolicyVersion, b: ApprovalPolicyVersion) {
  if (!sameTarget(a, b) || endsBy(b, a.effectiveFrom) || endsBy(a, b.effectiveFrom)) return false;
  const x = a.conditions, y = b.conditions;
  if (equalityKeys.some(k => x[k] !== undefined && y[k] !== undefined && x[k] !== y[k])) return false;
  // Both evidence minima can be met at 100. Monetary bounds are inclusive, in minor units.
  return (x.minAmountMinor ?? 0) <= (y.maxAmountMinor ?? Infinity)
    && (y.minAmountMinor ?? 0) <= (x.maxAmountMinor ?? Infinity);
}

/** The publisher must serialize publication and atomically retire the superseded version. */
export function validateApprovalPublication(
  candidate: unknown, existing: readonly ApprovalPolicyVersion[], at?: string,
): string[] {
  const parsed = approvalPolicyVersionSchema.safeParse(candidate);
  if (!parsed.success) return validateApprovalPolicyVersion(candidate);
  const p = parsed.data;
  const history = z.array(approvalPolicyVersionSchema).safeParse(existing);
  if (!history.success) return ["Invalid policy history"];
  if (p.status !== "published") return ["A publication must have published status"];
  if (!p.action) return ["Publication requires a registered action"];
  if (!approvalActions.some(a => a.action === p.action && a.modes.includes(p.mode))) {
    return ["No registered action supports this target and mode"];
  }
  if ((p.mode === "automatic" || p.mode === "exception_only") && (!p.companyId || !p.branchId || !p.subtype)) {
    return ["Automation requires an exact company, branch and subtype"];
  }
  if (at !== undefined && (!instant.safeParse(at).success || endsBy(p, at))) return ["Invalid or expired publication time"];
  if (p.companyId === null && !p.inheritGlobal) return ["Global inheritance must be explicit"];
  let latest = 0;
  for (const row of history.data) {
    if (row.status === "draft") continue;
    if (row.policyId === p.policyId) {
      if (!sameTarget(row, p)) return ["A version cannot change its policy target"];
      if (at !== undefined && row.status === "published" && compareInstant(p.effectiveFrom, at) > 0) {
        return ["A replacement cannot retire a current policy before taking effect"];
      }
      latest = Math.max(latest, row.version);
    } else if (row.status === "published" && (row.companyId !== null || row.inheritGlobal) && overlaps(p, row)) {
      return ["Another published policy overlaps this scope, target, interval and conditions"];
    }
  }
  return p.version === latest + 1 ? [] : ["The next sequential policy version is required"];
}

const inputSchema = z.strictObject({
  action: actionCode, module: moduleCode, subtype: token.nullable(),
  companyId: id, branchId: id.nullable(), at: instant, policies: z.array(approvalPolicyVersionSchema),
  registered: z.boolean(), authorized: z.boolean(), allowAutomatic: z.boolean(),
  supportedModes: z.array(mode).optional(), facts: factsSchema,
  eligibleRoleIds: z.array(id), exception: z.boolean().optional(),
});

function matchConditions(c: ApprovalConditions, f: ApprovalFacts): "yes" | "no" | "unknown" {
  let unknown = false;
  for (const key of equalityKeys) {
    if (c[key] === undefined) continue;
    if (f[key] === undefined) unknown = true;
    else if (c[key] !== f[key]) return "no";
  }
  if (c.minAmountMinor !== undefined || c.maxAmountMinor !== undefined) {
    if (f.amountMinor === undefined) unknown = true;
    else if (f.amountMinor < (c.minAmountMinor ?? 0) || f.amountMinor > (c.maxAmountMinor ?? Infinity)) return "no";
  }
  if (c.minEvidenceQuality !== undefined) {
    if (f.evidenceQuality === undefined) unknown = true;
    else if (f.evidenceQuality < c.minEvidenceQuality) return "no";
  }
  return unknown ? "unknown" : "yes";
}

function priority(p: ApprovalPolicyVersion) {
  const scope = p.branchId !== null ? 2 : p.companyId !== null ? 1 : 0;
  const target = p.subtype ? 3 : p.action ? 2 : p.module ? 1 : 0;
  return 4 * scope + target;
}

function hold(reason: string, policy: ApprovalPolicyVersion | null = null): ApprovalPolicyResolution {
  return { status: "hold", reason, policy, steps: [] };
}

/** No ambient time, tie breaking by array order, or implied fallback to approval. */
export function resolveApprovalPolicy(input: ApprovalPolicyInput): ApprovalPolicyResolution {
  if (input?.authorized !== true) return { status: "deny", reason: "not_authorized", policy: null, steps: [] };
  if (input.registered !== true) return hold("unknown_action");
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return hold("invalid_policy_or_context");
  const ctx = parsed.data;
  const registered = approvalActions.find(a => a.action === ctx.action && a.module === ctx.module);
  if (!registered) return hold("unknown_action");
  const matches: ApprovalPolicyVersion[] = [];
  for (const p of ctx.policies) {
    if (p.status !== "published" || compareInstant(p.effectiveFrom, ctx.at) > 0 || endsBy(p, ctx.at)) continue;
    if (p.companyId === null ? !p.inheritGlobal : p.companyId !== ctx.companyId) continue;
    if (p.branchId !== null && p.branchId !== ctx.branchId) continue;
    if ((p.module && p.module !== ctx.module) || (p.action && p.action !== ctx.action)
      || (p.subtype && p.subtype !== ctx.subtype)) continue;
    const match = matchConditions(p.conditions, ctx.facts);
    if (match === "unknown") return hold("missing_material_fact");
    if (match === "yes") matches.push(p);
  }
  if (!matches.length) return hold("no_matching_policy");
  matches.sort((a, b) => priority(b) - priority(a));
  if (matches.some((p, i) => i > 0 && priority(p) === priority(matches[i - 1]))) return hold("policy_conflict");
  const policy = matches[0];
  if (!registered.modes.includes(policy.mode) || (ctx.supportedModes && !ctx.supportedModes.includes(policy.mode))) {
    return hold("unsupported_mode", policy);
  }
  if (ctx.exception === undefined && matches.some(p => p.fallback !== undefined)) return hold("missing_material_fact");
  const steps = ctx.exception ? policy.fallback : policy.steps;
  if (!steps) return hold("missing_exception_route", policy);
  if (!steps.length && !ctx.allowAutomatic) return hold("automatic_not_allowed", policy);
  // More local routing can change assignees, but cannot remove stages or downgrade unanimity.
  for (const parent of matches.slice(1)) {
    const required = ctx.exception ? parent.fallback : parent.steps;
    if (!required || required.length > steps.length ||
        required.some((s, i) => s.rule === "all" && steps[i].rule !== "all")) return hold("stricter_parent", policy);
  }
  const eligible = new Set(ctx.eligibleRoleIds);
  if (steps.some(s => !eligible.has(s.roleId))) return hold("missing_reviewer", policy);
  return { status: "route", reason: ctx.exception ? "exception_route" : "policy_match", policy, steps };
}
