import { expect, it, vi } from "vitest";
import { reusePendingSearch } from "./pending-search";

it("T26 reuses only a pending request and never replays previously authorized snippets", async () => {
  const requests = new Map<string, Promise<string>>();
  const start = vi.fn().mockResolvedValueOnce("private snippet").mockResolvedValueOnce("denied");
  const pending = reusePendingSearch(requests, "same query", start);
  expect(reusePendingSearch(requests, "same query", start)).toBe(pending);
  expect(await pending).toBe("private snippet");
  expect(requests.size).toBe(0);
  expect(await reusePendingSearch(requests, "same query", start)).toBe("denied");
  expect(start).toHaveBeenCalledTimes(2);
});

it("T26 a rejected or retired attempt cannot evict a new session's pending search", async () => {
  const requests = new Map<string, Promise<string>>();
  const rejected = reusePendingSearch(requests, "query", () => Promise.reject(new Error("denied")));
  requests.clear();
  let finish!: (value: string) => void;
  const newer = reusePendingSearch(requests, "query", () => new Promise<string>(resolve => { finish = resolve; }));
  await expect(rejected).rejects.toThrow("denied");
  expect(requests.get("query")).toBe(newer);
  finish("fresh");
  await newer;
  expect(requests.size).toBe(0);
  await expect(reusePendingSearch(requests, "query", () => Promise.reject(new Error("expired")))).rejects.toThrow();
  expect(requests.size).toBe(0);
});
