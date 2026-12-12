// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DependentLinkSummary } from "@/features/hr/employees/compliance/dependent-link-summary";

afterEach(cleanup);

it("shows only the changed document numbers, with the final link count, until changes are undone", () => {
  const existing = [{ document_id: 1, document_no: "DMS-01" }, { document_id: 2, document_no: "DMS-02" }];
  const additions = [{ document_no: "DMS-03" }, { document_no: "DMS-04" }];
  const view = render(<DependentLinkSummary existing={existing} additions={additions} removals={new Set([2])}/>);
  const summary = screen.getByRole("status").textContent;
  expect(summary).toContain("Document links after saving (3)");
  expect(summary).toContain("Link (2) — DMS-03, DMS-04");
  expect(summary).toContain("Unlink (1) — DMS-02");
  expect(summary).toContain("keeps the original documents in DMS");
  expect(summary).not.toContain("DMS-01");
  view.rerender(<DependentLinkSummary existing={existing} additions={[]} removals={new Set()}/>);
  expect(screen.queryByRole("status")).toBeNull();
});

it("does not leak internal identifiers when the current read lacks document numbers", () => {
  render(<DependentLinkSummary existing={[]} additions={[{ document_no: " " }]} removals={new Set([98765])}/>);
  const summary = screen.getByRole("status").textContent;
  expect(summary).toContain("Link (1) — Number unavailable");
  expect(summary).toContain("Unlink (1) — Number unavailable");
  expect(summary).not.toContain("98765");
});
