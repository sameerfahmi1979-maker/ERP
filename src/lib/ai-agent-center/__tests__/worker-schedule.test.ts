import { describe, expect, it } from "vitest";
import { workerScheduleLabel } from "../controls";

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
