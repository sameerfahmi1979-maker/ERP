import { z } from "zod";

export const AGENT_RUNTIME_STAGES = ["intake", "ai_fill", "review", "lifecycle"] as const;
const stage = z.enum(AGENT_RUNTIME_STAGES);
export type AgentRuntimeStage = z.infer<typeof stage>;

const timestamp = z.iso.datetime({ offset: true });
const count = z.int().nonnegative();
export const monitorOutcomeSchema = z.enum([
  "discovered", "uploaded", "aiFilled", "filed", "duplicates", "renewals", "held", "failed",
]);
export type AgentCenterMonitorOutcome = z.infer<typeof monitorOutcomeSchema>;

const caseReference = z.strictObject({
  caseId: z.uuid(),
  legacyCaseId: z.uuid().nullable(),
  title: z.string().min(1).max(1024),
  sessionCode: z.string().regex(/^[A-Za-z0-9_-]+$/).max(100).nullable(),
  documentId: z.int().positive().nullable(),
});

const monitorCase = caseReference.extend({
  stage,
  state: z.enum(["waiting", "running", "held", "filed", "duplicate", "renewed", "failed", "closed"]),
});

const event = caseReference.extend({
  id: z.string().regex(/^(?:(?:approval|discard|renewal|failure):)?[1-9][0-9]{0,18}$/),
  stage,
  kind: z.enum(["discovered", "pending", "processing", "retry", "blocked", "completed", "superseded"]),
  outcome: z.string().regex(/^[a-z][a-z0-9_]*$/).max(100).nullable(),
  occurredAt: timestamp,
  terminal: z.boolean(),
});

const runtime = z.strictObject({
  stage,
  enabled: z.boolean().nullable(),
  paused: z.boolean().nullable(),
  mode: z.enum(["observe", "recommend", "execute"]).nullable(),
  controlVersion: count.nullable(),
  acknowledgedVersion: count.nullable(),
  acknowledgedAt: timestamp.nullable(),
  runNowAt: timestamp.nullable(),
  lastRunAt: timestamp.nullable(),
  lastRunStatus: z.enum(["completed", "failed"]).nullable(),
  heartbeatAt: timestamp.nullable(),
  // Absent with an older monitor RPC, null when no visible evidence exists.
  lastWorkAt: timestamp.nullable().optional(),
  lastScanAt: timestamp.nullable().optional(),
  workerGrantsPresent: z.boolean().nullable().optional(),
  windowOpen: z.boolean().nullable().optional(),
  discoveryActive: z.boolean().optional(),
  heartbeatStatus: z.enum(["unbound", "online", "stale", "offline"]),
  queue: z.strictObject({ waiting: count, running: count, held: count, retryScheduled: count }),
  schedule: z.strictObject({
    timezone: z.string().min(1).max(100),
    nextRunAt: timestamp.nullable(),
    intervalSeconds: z.int().positive(),
  }).nullable(),
});

const runtimes = z.tuple([
  runtime.extend({ stage: z.literal("intake") }),
  runtime.extend({ stage: z.literal("ai_fill") }),
  runtime.extend({ stage: z.literal("review") }),
  runtime.extend({ stage: z.literal("lifecycle") }),
]);

export const agentCenterMonitorSchema = z.strictObject({
  confirmedAt: timestamp,
  canControl: z.boolean(),
  runtimes,
  scopeCoverage: z.strictObject({ scoped: count, observed: count }).optional(),
  scopeRuntimes: z.array(z.strictObject({
    branchId: z.int().positive().nullable(),
    branchLabel: z.string().min(1).max(200),
    runtimes,
  })).optional(),
  counts: z.record(monitorOutcomeSchema, count),
  // Older monitor overloads cannot confirm these outcomes. Never synthesize zeros.
  business: z.strictObject({
    reviewed: count, approved: count, recovered: count, exceptions: count, pendingRecovery: count,
    categoriesCreated: count, typesCreated: count, metadataCreated: count, tagsCreated: count, tagsAssigned: count,
  }).optional(),
  events: z.array(event).max(50),
  attention: z.array(event).max(10),
  selectedCase: monitorCase.nullable(),
  selectedEvents: z.array(event).max(100),
  hasMore: z.boolean(),
}).refine(({ counts, business }) => !business || (
  business.reviewed <= counts.uploaded && business.approved <= counts.uploaded
  && business.recovered <= counts.filed + counts.renewals
  && business.pendingRecovery + business.exceptions <= counts.discovered
)).refine(({ scopeCoverage, scopeRuntimes }) => {
  if (!scopeCoverage || !scopeRuntimes) return !scopeCoverage && !scopeRuntimes;
  return scopeCoverage.scoped === scopeRuntimes.length
    && scopeCoverage.observed === scopeRuntimes.filter(scope => scope.runtimes.some(runtime => runtime.heartbeatAt !== null)).length
    && new Set(scopeRuntimes.map(scope => scope.branchId)).size === scopeRuntimes.length;
});

export type AgentCenterMonitor = z.infer<typeof agentCenterMonitorSchema>;
export type AgentCenterMonitorRuntime = z.infer<typeof runtime>;
export type AgentCenterMonitorEvent = z.infer<typeof event>;
