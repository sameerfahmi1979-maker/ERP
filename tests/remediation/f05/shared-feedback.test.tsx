// @vitest-environment jsdom
import "./setup";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import ProtectedError from "@/app/(protected)/error";
import ProtectedLoading from "@/app/(protected)/loading";
import AccessDenied from "@/app/(protected)/access-denied/page";
import { WorkspaceDraftProvider, useWorkspaceDraftStoreContext } from "@/components/workspace/workspace-draft-provider";
import { WorkspaceUiMemoryProvider } from "@/hooks/use-persistent-ui-state";
import { ERPEmptyState } from "@/components/erp/empty-state";
import { RecordCollection } from "@/components/erp/table/record-collection";
import { EmailAttachmentPreview } from "@/components/erp/email/email-attachment-preview";
import type { ERPTableServerRead } from "@/components/erp/table/erp-table-types";

vi.mock("next/navigation", () => ({ usePathname: () => "/synthetic" }));
vi.mock("@/components/erp/export/erp-export-menu", () => ({ ERPExportMenu: () => null }));
vi.mock("@/lib/observability/safe-diagnostic", () => ({ reportSafeDiagnostic: () => "MON-SYNTHETIC" }));
afterEach(cleanup);

it("keeps the same workspace store while recovering the page without replaying a write", async () => {
  const retry = vi.fn();
  function Page() {
    const store = useWorkspaceDraftStoreContext()!;
    const [failed, setFailed] = useState(false);
    if (failed) return <ProtectedError error={new Error("PRIVATE DETAIL")} retry={() => { retry(); setFailed(false); }} />;
    return <button type="button" onClick={() => {
      store.setDraft("draft:tab:synthetic:edit", { notes: "Pending notes" });
      setFailed(true);
    }}>{store.getDraft("draft:tab:synthetic:edit")?.notes ?? "Edit"}</button>;
  }
  render(<WorkspaceDraftProvider><Page /></WorkspaceDraftProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByText(/MON-SYNTHETIC/);
  expect(screen.getByRole("alert").textContent).toContain("check the record");
  expect(document.body.textContent).not.toContain("PRIVATE DETAIL");
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.getByText("Pending notes")).toBeTruthy();
});

it("announces loading separately from access denial and gives the next step", () => {
  const view = render(<ProtectedLoading />);
  expect(screen.getByRole("status").textContent).toMatch(/Loading page/);
  expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(<AccessDenied />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("company and branch");
});

it("an empty-state action cannot submit its enclosing draft", () => {
  const submit = vi.fn(), action = vi.fn();
  render(<form onSubmit={submit}><ERPEmptyState title="No entries" actionLabel="Choose" onAction={action} /></form>);
  expect(screen.getByRole("status").textContent).toContain("No entries");
  fireEvent.click(screen.getByRole("button", { name: "Choose" }));
  expect(action).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it("keeps raw generation failures out of the attachment preview", () => {
  const view = render(<EmailAttachmentPreview format="csv" isLoading />);
  expect(screen.getByRole("status").textContent).toContain("Generating CSV");
  view.rerender(<EmailAttachmentPreview format="csv" error="PRIVATE DETAIL" />);
  expect(screen.getByRole("alert").textContent).toContain("another available format");
  expect(document.body.textContent).not.toContain("PRIVATE DETAIL");
});

type Row = { id: number };
function collection(presentation: "worklist" | "embedded", totalCount: number | null, pageIndex = 0, isLoading = false) {
  const onPaginationChange = vi.fn();
  const serverRead: ERPTableServerRead<Row> = {
    totalCount, pagination: { pageIndex, pageSize: 25 }, sorting: [], globalFilter: "sample", columnFilters: [],
    onPaginationChange, onSortingChange: vi.fn(), onGlobalFilterChange: vi.fn(), onColumnFiltersChange: vi.fn(), filters: [],
  };
  render(<FluentProvider theme={webLightTheme}><WorkspaceUiMemoryProvider>
    <RecordCollection<Row> id="feedback" rows={[]} fields={[{ id: "id", label: "ID", path: "id" }]}
      presentation={presentation} serverRead={serverRead} isLoading={isLoading} renderRecord={row => row.id} />
  </WorkspaceUiMemoryProvider></FluentProvider>);
  return onPaginationChange;
}

for (const mode of ["worklist", "embedded"] as const) {
  it(`${mode} has one loading state and no empty or failed result during a pending read`, () => {
    collection(mode, null, 0, true);
    expect(screen.getAllByText("Loading records…")).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/could not yet be verified|unavailable|No records|Showing 0/i);
  });

  it(`${mode} recovers a page outside the filtered result without claiming no matches`, () => {
    const change = collection(mode, 3, 2);
    expect(document.body.textContent).not.toMatch(/No records match|Page 3 of 1/);
    fireEvent.click(screen.getByRole("button", { name: "Return to first page" }));
    expect(change).toHaveBeenCalledOnce();
    expect(change.mock.calls[0][0]({ pageIndex: 2, pageSize: 25 })).toEqual({ pageIndex: 0, pageSize: 25 });
  });

  it(`${mode} cannot present an incomplete filtered page as no matches`, () => {
    collection(mode, 3);
    expect(screen.getByText(/matching records could not be loaded/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/No records match/);
  });
}
