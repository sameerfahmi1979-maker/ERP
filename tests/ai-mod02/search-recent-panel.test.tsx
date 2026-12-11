// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SearchRecentPanel } from "@/features/ai/common/search/search-recent-panel";

const clear = vi.hoisted(() => vi.fn());
vi.mock("@/server/actions/ai/common/search", () => ({ clearRecentSearchesAction: clear }));
const recent = [{id: 1, searchText: "Sample record", entityTypes: [], searchMode: "quick_keyword" as const,
  resultCount: 1, createdAt: "2026-10-01T00:00:00Z"}];
afterEach(() => { cleanup(); clear.mockReset(); });

it("does not offer a clear operation to viewers", () => {
  render(<SearchRecentPanel recent={recent} canClear={false} onClear={vi.fn()} onSelect={vi.fn()} />);
  expect(screen.getByText("Sample record")).toBeTruthy();
  expect(screen.queryByRole("button", {name: "Clear all"})).toBeNull();
});

it.each(["denied", "offline"])("keeps history visible after a %s clear and permits retry", async reason => {
  if (reason === "denied") clear.mockResolvedValueOnce({success: false, error: "PRIVATE"});
  else clear.mockRejectedValueOnce(new Error("PRIVATE"));
  const onClear = vi.fn();
  render(<SearchRecentPanel recent={recent} canClear onClear={onClear} onSelect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", {name: "Clear all"}));
  expect((await screen.findByRole("alert")).textContent).not.toContain("PRIVATE");
  expect(screen.getByText("Sample record")).toBeTruthy();
  expect(onClear).not.toHaveBeenCalled();
  clear.mockResolvedValueOnce({success: true});
  fireEvent.click(screen.getByRole("button", {name: "Clear all"}));
  await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1));
});
