// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SupplyActions } from "@/features/supply/supply-actions";
import type { SupplyWorkspace } from "@/lib/supply/contracts";

const navigation = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: navigation.push, refresh: vi.fn() }) }));
vi.mock("next/form", () => ({ default: "form" }));
vi.mock("@/server/actions/inventory/stock-movements", () => ({ saveSupplyAction: vi.fn() }));
afterEach(() => { cleanup(); navigation.push.mockReset(); });

const workspace: SupplyWorkspace = {
  branch: 31, name: "Synthetic branch", rights: ["supply.purchase", "supply.purchase.approve"], company_setup: false,
  units: [], items: [], owners: [], bins: [], policies: [], demands: [],
  purchases: [{ id: 12, label: "Ineligible recent line", approved_at: null, quantity: 2,
    delivered: 0, item_id: 1, uom: 1, supplier: null }],
};
const row = { id: 101, label: "Eligible old line", item: "Synthetic", quantity: 3, unit: "EA", supplier: "Vendor", reason: "For review" };

describe("T23 procurement review", () => {
  it("selects only from the scoped approval queue, preserves filter, page and receipt history", () => {
    render(<SupplyActions workspace="procurement" data={workspace} queueView={{
      kind: "purchase-approval", open: true, search: "old", page: 5, scope: "7.31", receiptPage: 3,
      result: { queue: "purchase-approval", rows: [row], page: 5, pageSize: 25, totalCount: 101 },
    }} />);
    expect(screen.getByText("Purchase amount unavailable. Financial commitment unverified.")).toBeTruthy();
    const options = within(screen.getByLabelText("Pending purchase line"));
    expect(options.getByRole("option", { name: /Eligible old line/ })).toBeTruthy();
    expect(options.queryByText("Ineligible recent line")).toBeNull();
    expect(screen.getByText("Showing 101–101 of 101 matching records")).toBeTruthy();
    const previous = new URL(screen.getByRole("link", { name: "Previous" }).getAttribute("href")!, "https://example.invalid");
    expect(Object.fromEntries(previous.searchParams)).toEqual({
      branch: "31", scope: "7.31", queueKind: "purchase-approval", queueSearch: "old", queuePage: "4", receiptPage: "3",
    });
    expect(screen.getByRole("option", { name: "Return for correction" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Reject" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Approve quantity only" })).toBeTruthy();
  });

  it("clears receiving filters when opening approval and never substitutes recent history on failure", () => {
    render(<SupplyActions workspace="procurement" data={workspace} queueView={{
      kind: "receiving", open: true, search: "delivery", page: 9, result: null,
    }} />);
    fireEvent.change(screen.getByLabelText("Choose an action"), { target: { value: "purchase:review" } });
    expect(navigation.push.mock.calls[0][0]).toBe("/modules/procurement?branch=31&queueKind=purchase-approval&queueSearch=&queuePage=1");
    expect(screen.queryByLabelText("Pending purchase line")).toBeNull();
    cleanup();
    render(<SupplyActions workspace="procurement" data={workspace} queueView={{
      kind: "purchase-approval", open: true, search: "", page: 1, result: null,
    }} />);
    expect(screen.getByRole("alert").textContent).toContain("could not be loaded");
    expect((screen.getByRole("button", { name: "Review an independent purchase line" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers corrections separately to preparers and hides approval without the approval capability", () => {
    render(<SupplyActions workspace="procurement" data={{ ...workspace, rights: ["supply.purchase"] }} queueView={{
      kind: "purchase-correction", open: true, search: "", page: 1,
      result: { queue: "purchase-correction", rows: [row], page: 1, pageSize: 25, totalCount: 1 },
    }} />);
    expect(within(screen.getByLabelText("Returned purchase line")).getByRole("option", { name: /Eligible old line/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Review an independent purchase line" })).toBeNull();
  });
});
