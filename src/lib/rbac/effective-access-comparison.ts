/**
 * Compare resolved decisions against the same fixed set of cases. A missing
 * decision (e.g. an unavailable resolver) is never evidence of a denial.
 * For review only. This does not grant access or infer grants from role names.
 */
export type EffectiveAccessDecision = Readonly<{
  actorId: number;
  companyId: number | null;
  branchId: number | null;
  action: string;
  sensitivity: string;
  /** Stable fixture key including relevant subject, revision and workflow state. */
  transactionState: string;
  allowed: boolean;
  reason: string;
}>;

function indexDecisions(rows: readonly EffectiveAccessDecision[]) {
  const decisions = new Map<string, EffectiveAccessDecision>();
  const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
  for (const row of rows) {
    const { actorId, companyId, branchId, action, sensitivity, transactionState } = row;
    if (!validId(actorId) || (companyId !== null && !validId(companyId)) ||
        (branchId !== null && (companyId === null || !validId(branchId))) ||
        typeof row.allowed !== "boolean" ||
        [action, sensitivity, transactionState, row.reason].some(s => typeof s !== "string" || !s.trim())) {
      throw new Error("Invalid effective access decision.");
    }
    const key = JSON.stringify([actorId, companyId, branchId, action, sensitivity, transactionState]);
    if (decisions.has(key)) throw new Error("Duplicate effective access decision.");
    decisions.set(key, row);
  }
  return decisions;
}

type Change = { before: EffectiveAccessDecision; after: EffectiveAccessDecision };

export function compareEffectiveAccess(
  current: readonly EffectiveAccessDecision[], proposed: readonly EffectiveAccessDecision[],
) {
  const baseline = indexDecisions(current);
  const candidate = indexDecisions(proposed);
  const added: Change[] = [], removed: Change[] = [], reasonChanged: Change[] = [];
  if (!baseline.size || baseline.size !== candidate.size) throw new Error("Incomplete effective access comparison.");
  for (const [key, before] of baseline) {
    const after = candidate.get(key);
    if (!after) throw new Error("Effective access cases do not match.");
    if (before.allowed !== after.allowed) {
      (after.allowed ? added : removed).push({ before, after });
    } else if (before.reason !== after.reason) {
      reasonChanged.push({ before, after });
    }
  }
  return { compared: baseline.size, added, removed, reasonChanged };
}
