import { describe, expect, it } from "vitest";
import { controlRequestSchema, workerScheduleLabel } from "../controls";

describe("worker schedule display", () => {
  it.each([
    [0.5, "Every 30 sec"], [0.75, "Every 45 sec"],
    [1, "Every 1 min"], [1.5, "Every 1 min 30 sec"], [15, "Every 15 min"],
  ] as const)("shows the real interval for %s minutes", (intervalMinutes, expected) => {
    expect(workerScheduleLabel({ intervalMinutes, dailyTime: null })).toBe(expected);
  });

  it("gives a fixed daily schedule precedence over the stored interval", () => {
    expect(workerScheduleLabel({ intervalMinutes: 0.5, dailyTime: "08:00" })).toBe("Daily at 08:00");
  });
});

describe("worker schedule command boundaries", () => {
  const draft = {
    action: "configure", agent: "dms.review", companyId: 1, branchId: 2,
    expectedRevision: 3, requestId: "94000000-0000-4000-8000-000000000001", reason: "Schedule fixture",
    intervalMinutes: 0.5, mode: "recommend", timeZone: "Asia/Dubai", batchLimit: 10, maxConcurrency: 1,
  };
  it.each([
    [null, null, null, true], ["08:00", null, null, false], ["08:00", "08:00", null, false],
    ["08:00", "17:00", "08:00", true], ["08:00", "17:00", "17:00", false],
    ["22:00", "06:00", "05:59", true], ["22:00", "06:00", "06:00", false],
    ["22:00", "06:00", "21:59", false], ["22:00", "06:00", "22:00", true],
  ] as const)("validates %s to %s at %s", (windowStart, windowEnd, dailyTime, accepted) => {
    expect(controlRequestSchema.safeParse({ ...draft, windowStart, windowEnd, dailyTime }).success).toBe(accepted);
  });

  it("rejects scheduling parameters on a one-time run or activation parameters on a schedule", () => {
    expect(controlRequestSchema.safeParse({ ...draft, action: "run_now" }).success).toBe(false);
    expect(controlRequestSchema.safeParse({ ...draft, enabled: true }).success).toBe(false);
  });
});
