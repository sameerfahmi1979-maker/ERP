import { z } from "zod";

export const AGENT_CONTROL_STAGES = {
  "dms.intake": "intake",
  "dms.ai-fill": "ai_fill",
  "dms.review": "review",
  "dms.lifecycle": "lifecycle",
} as const;

export const AGENT_OPERATE_PERMISSION = "dms.agents.operate";
export const AGENT_SCHEDULE_PERMISSION = "dms.agents.schedule";
export const AGENT_CONTROL_VIEW_PERMISSIONS = [
  AGENT_OPERATE_PERMISSION,
  AGENT_SCHEDULE_PERMISSION,
  "dms.admin",
  "dms.documents.view",
] as const;

export const agentScopeSchema = z.strictObject({
  companyId: z.int().positive(),
  branchId: z.int().positive().nullable(),
  agent: z.enum(Object.keys(AGENT_CONTROL_STAGES) as (keyof typeof AGENT_CONTROL_STAGES)[]),
});

const command = agentScopeSchema.extend({
  expectedRevision: z.int().nonnegative(),
  requestId: z.uuid(),
  reason: z.string().trim().min(1).max(240),
});
const mode = z.enum(["observe", "recommend"]);
const timeOfDay = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/).nullable();
const intervalMinutes = z.number().min(0.5).max(10080)
  .refine(value => Number.isInteger(value * 60));
const timeZone = z.string().min(1).max(128);
const maxConcurrency = z.int().min(1).max(4);
const batchLimit = z.int().min(1).max(100);
const timestamp = z.iso.datetime({ offset: true }).nullable();

export const controlRequestSchema = z.union([
  command.extend({ action: z.enum(["on", "off", "pause", "resume", "run_now"]) }),
  command.extend({
    action: z.literal("configure"),
    mode,
    intervalMinutes,
    timeZone,
    maxConcurrency,
    batchLimit,
    dailyTime: timeOfDay.optional(),
    windowStart: timeOfDay.optional(),
    windowEnd: timeOfDay.optional(),
  }).refine(({ dailyTime, windowStart, windowEnd }) => {
    if (!windowStart || !windowEnd) return !windowStart && !windowEnd;
    if (windowStart === windowEnd) return false;
    if (!dailyTime) return true;
    return windowStart < windowEnd
      ? dailyTime >= windowStart && dailyTime < windowEnd
      : dailyTime >= windowStart || dailyTime < windowEnd;
  }, { message: "Choose a valid working window containing the daily run." }),
]);

export const controlStateSchema = z.strictObject({
  enabled: z.boolean(),
  paused: z.boolean(),
  revision: z.int().nonnegative(),
  mode,
  workerBound: z.boolean(),
  intervalMinutes,
  timeZone,
  maxConcurrency,
  batchLimit,
  dailyTime: timeOfDay,
  windowStart: timeOfDay,
  windowEnd: timeOfDay,
  nextRunAt: timestamp,
  runNowAt: timestamp,
  workerSeenAt: timestamp,
  workerBuild: z.string().max(128).nullable(),
  acknowledgedRevision: z.int().nonnegative().nullable(),
  acknowledgedAt: timestamp,
  lastRunAt: timestamp,
  lastRunStatus: z.enum(["completed", "failed"]).nullable(),
  canOperate: z.boolean(),
  canConfigure: z.boolean(),
});

const controlReceiptSchema = z.strictObject({
  requestId: z.uuid(),
  acceptedRevision: z.int().nonnegative(),
  acceptedRunId: z.uuid().nullable(),
  replayed: z.boolean(),
});

export const controlResponseSchema = z.strictObject({
  state: controlStateSchema,
  receipt: controlReceiptSchema,
});

export type AgentControlScope = z.infer<typeof agentScopeSchema>;
export type AgentControlRequest = z.infer<typeof controlRequestSchema>;
export type AgentControlState = z.infer<typeof controlStateSchema>;
export type AgentControlReceipt = z.infer<typeof controlReceiptSchema>;
export type AgentControlResult = ({ ok: true } & z.infer<typeof controlResponseSchema>) |
  { ok: false; reason: "unavailable" | "invalid" | "denied" | "conflict" | "unconfirmed" };

/** The ERP stores minutes and accepts sub-minute schedules in whole seconds. */
export function workerScheduleLabel(schedule: Pick<AgentControlState, "dailyTime" | "intervalMinutes">) {
  if (schedule.dailyTime) return `Daily at ${schedule.dailyTime}`;
  const seconds = Math.round(schedule.intervalMinutes * 60);
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return `Every ${seconds} sec`;
  if (seconds % 60 === 0) return `Every ${minutes} min`;
  return `Every ${minutes} min ${seconds % 60} sec`;
}
