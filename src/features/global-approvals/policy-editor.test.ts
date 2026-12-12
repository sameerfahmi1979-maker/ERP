// @vitest-environment jsdom
import { createElement, type ComponentProps, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
import { approvalActions } from "@/lib/global-approvals/registry";
import PolicyEditor from "./policy-editor";

const { refresh, save } = vi.hoisted(() => ({ refresh: vi.fn(), save: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }), usePathname: () => "/admin/approvals" }));
vi.mock("@/server/actions/global-approvals/policies", () => ({ saveGlobalApprovalPolicy: save }));
// Isolate the editor from Fluent's native table layout and measurement dependencies.
vi.mock("@/components/erp/table/erp-data-table", () => ({
  ERPDataTable: ({ toolbarSlot, columns, data }: {
    toolbarSlot: ReactNode;
    columns: { id?: string; cell: (info: { row: { original: ApprovalPolicyVersion } }) => ReactNode }[];
    data: ApprovalPolicyVersion[];
  }) => createElement("div", null, toolbarSlot, ...data.map(original =>
    createElement("div", { key: original.policyId + original.version },
      columns.find(column => column.id === "actions")!.cell({ row: { original } })))),
}));

const draft: ApprovalPolicyVersion = {
  policyId: "4f20722f-cb87-476b-bae5-d149b8482a40", version: 1, status: "draft",
  companyId: 1, branchId: 10, inheritGlobal: false,
  module: "hr", action: "hr.wps.release", subtype: null,
  mode: "single", conditions: { risk: "critical" }, steps: [{ roleId: 4, rule: "one" }],
  effectiveFrom: "2026-10-01T00:00:00+04:00", effectiveUntil: null,
};
const props: ComponentProps<typeof PolicyEditor> = {
  policies: [draft], roleOptions: [{ id: 4, name: "Payments reviewer", companyId: 1, scope: "company", moduleCode: null }],
  companyOptions: [{ id: 1, name: "North" }, { id: 2, name: "South" }],
  branchOptions: [{ id: 10, companyId: 1, name: "Branch A" }, { id: 11, companyId: 2, name: "Branch B" }],
  actionOptions: approvalActions.map(entry => entry.action), canManage: true, ownDraftKeys: [], policyOwners: {},
};
const editor = (changes: Partial<typeof props> = {}) => createElement(PolicyEditor, { ...props, ...changes });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const reason = () => fireEvent.change(screen.getByLabelText(/Change reason/), { target: { value: "  Annual review  " } });

beforeEach(() => { save.mockReset().mockResolvedValue({ ok: true }); refresh.mockReset(); });
afterEach(cleanup);

it("restricts draft editing and separates proposal from publication", () => {
  const { rerender } = render(editor({ canManage: false }));
  expect(screen.queryByText("New policy")).toBeNull();
  expect(screen.queryByText("Publish")).toBeNull();
  expect(screen.queryByText("Edit draft")).toBeNull();
  rerender(editor({ ownDraftKeys: [draft.policyId + ":1"] }));
  expect(button("Edit draft")).toBeTruthy();
  expect(screen.queryByText("Publish")).toBeNull();
  expect(screen.queryByText("New version")).toBeNull();
});

it("publishes the exact reviewed draft, requires a reason and refreshes after confirmation", async () => {
  render(editor());
  fireEvent.click(button("Publish"));
  expect(screen.getByRole("region", { name: "Policy summary" }).textContent).toContain("treasury review is enabled");
  fireEvent.click(button("Publish policy"));
  expect(save).not.toHaveBeenCalled();
  reason();
  fireEvent.click(button("Publish policy"));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledExactlyOnceWith(draft, "publish", "Annual review", draft);
  expect(screen.getByText(/Policy published/)).toBeTruthy();
});

it.each([
  { branchId: 11 }, { steps: [{ roleId: 7, rule: "one" as const }] },
  { companyId: 2, branchId: 11 },
  { companyId: null, branchId: null, inheritGlobal: false },
  { subtype: "exit-bank-transfer" },
  { conditions: { risk: "high" as const } },
  { conditions: { revision: "stale" } },
  { conditions: { minEvidenceQuality: 99 } },
  { fallback: draft.steps },
  { conditions: { minAmountMinor: 25000 } },
])("blocks an incomplete or unavailable publication %j", invalid => {
  render(editor({ policies: [{ ...draft, ...invalid }] }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("detects overlapping policies and prevents publishing a replaced review", () => {
  const conflict = { ...draft, policyId: "other", status: "published" as const };
  const { rerender } = render(editor({ policies: [draft, conflict], policyOwners: { "other:1": "Review manager" } }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(true);
  expect(screen.getByText(/overlaps this scope/)).toBeTruthy();
  expect(screen.getByText(/conflicting policy.*other.*Version 1.*Review manager/)).toBeTruthy();
  rerender(editor({ policies: [{ ...draft, conditions: { risk: "low" } }] }));
  expect(screen.getByText(/policy or your access changed/)).toBeTruthy();
  expect(screen.queryByText("Publish policy")).toBeNull();
});

it("creates a successor with a locked target and retains the reviewed version on uncertain save", async () => {
  save.mockRejectedValueOnce(new Error("connection interrupted"));
  render(editor({ policies: [{ ...draft, status: "published" }] }));
  fireEvent.click(button("New version"));
  expect((screen.getByRole("combobox", { name: "Company" }) as HTMLButtonElement).disabled).toBe(true);
  reason();
  fireEvent.click(button("Save draft"));
  await screen.findByText(/outcome is unknown/);
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...draft, version: 2 }, "save", "Annual review", null);
  expect(button("Save draft").disabled).toBe(true);
  fireEvent.click(button("Refresh versions"));
  expect(refresh).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
});

it("keeps a rejected revocation open without claiming it succeeded", async () => {
  save.mockResolvedValueOnce({ ok: false, error: "Authority revoked" });
  render(editor({ policies: [{ ...draft, status: "published" }] }));
  fireEvent.click(button("Revoke"));
  reason();
  fireEvent.click(button("Revoke policy"));
  await screen.findByText("Authority revoked");
  const published = { ...draft, status: "published" };
  expect(save).toHaveBeenCalledExactlyOnceWith(published, "revoke", "Annual review", published);
  expect(refresh).not.toHaveBeenCalled();
});

it("keeps draft edits separate from the prior version and removes an emptied fallback", async () => {
  const source = { ...draft, fallback: draft.steps };
  render(editor({ policies: [source], ownDraftKeys: [draft.policyId + ":1"] }));
  fireEvent.click(button("Edit draft"));
  expect(button("Save draft").disabled).toBe(true);
  fireEvent.click(button("Remove unsupported exception route"));
  fireEvent.change(screen.getByLabelText("Minimum amount in minor units"), { target: { value: "0" } });
  expect(button("Save draft").disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Currency code"), { target: { value: "aed" } });
  reason();
  fireEvent.click(button("Save draft"));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledExactlyOnceWith({
    ...draft, conditions: { ...draft.conditions, minAmountMinor: 0, currency: "AED" },
  }, "save", "Annual review", source);
});

it("explains all four modes and every registered operation without exposing unsupported actions", () => {
  render(editor({ policies: [] }));
  for (const name of ["No Approval", "Automatic Approval", "Exception Only", "Manual Approval"]) {
    expect(screen.getAllByText(name).length).toBeGreaterThan(0);
  }
  for (const entry of approvalActions) expect(screen.getByText(entry.action)).toBeTruthy();
  expect(screen.getByText(/cannot authorize a priced commitment/)).toBeTruthy();
  expect(screen.getByText(/Unattended filing is paused/)).toBeTruthy();
  expect(screen.getByText(/HR uses the assigned leave workflow/)).toBeTruthy();
});

it.each([
  { module: "hr", action: "hr.leave.decide" },
  { module: "supply", action: "supply.purchase.commit" },
  { module: null, action: null },
  { module: "hr", action: "hr.unknown" },
])("keeps historical %j visible and excludes it from new policies", target => {
  const legacy = { ...draft, ...target };
  const loaded = { policies: [legacy], actionOptions: target.action ? [target.action] : [] };
  const { rerender } = render(editor(loaded));
  expect(screen.queryByText("New policy")).toBeNull();
  expect(screen.queryByText("Publish")).toBeNull();
  rerender(editor({ ...loaded, ownDraftKeys: [draft.policyId + ":1"] }));
  expect(screen.queryByText("Edit draft")).toBeNull();
  fireEvent.click(button("View"));
  expect(screen.getByRole("region", { name: "Policy summary" }).textContent).toContain(target.action ?? "Default");
  expect(save).not.toHaveBeenCalled();
});

it.each(["automatic", "exception_only"] as const)("permits exact DMS %s publication without starting workers and retains revocation", async mode => {
  const policy = { ...draft, module: "dms", action: "dms.document.file", mode, subtype: "EMIRATES_ID", steps: [],
    conditions: { revision: "a".repeat(64) }, ...(mode === "exception_only" ? { fallback: draft.steps } : {}) };
  const { rerender } = render(editor({ policies: [policy] }));
  fireEvent.click(button("Publish"));
  expect(screen.getByRole("region", { name: "Policy summary" }).textContent).toContain("Unattended filing is paused");
  reason();
  fireEvent.click(button("Publish policy"));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(policy, "publish", "Annual review", policy));
  save.mockClear();
  const published = { ...policy, status: "published" as const };
  rerender(editor({ policies: [published] }));
  expect(button("New version")).toBeTruthy();
  fireEvent.click(button("Revoke"));
  const summary = screen.getByRole("region", { name: "Policy summary" });
  expect(summary.textContent).toContain(mode === "automatic" ? "Automatic Approval" : "Exception Only");
  expect(summary.textContent).toContain("Unattended filing is paused");
  expect(summary.textContent).toContain("a".repeat(64));
  reason();
  fireEvent.click(button("Revoke policy"));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(published, "revoke", "Annual review", published));
});

it.each([
  { branchId: null }, { subtype: "invoice" }, { conditions: {} },
  { conditions: { revision: "a".repeat(64), minEvidenceQuality: 99 } },
  { fallback: draft.steps }, { mode: "exception_only" as const },
])("blocks incomplete or unsupported DMS publication %j", changes => {
  const policy = { ...draft, module: "dms", action: "dms.document.file", mode: "automatic" as const, subtype: "EMIRATES_ID",
    steps: [], conditions: { revision: "a".repeat(64) }, ...changes };
  render(editor({ policies: [policy] }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("keeps the exact filing hash and exception reviewer in the draft summary", () => {
  const policy = { ...draft, module: "dms", action: "dms.document.file", mode: "exception_only" as const,
    subtype: "EMIRATES_ID", steps: [], fallback: draft.steps, conditions: {} };
  render(editor({ policies: [policy], ownDraftKeys: [draft.policyId + ":1"] }));
  fireEvent.click(button("Edit draft"));
  const summary = screen.getByRole("region", { name: "Policy summary" });
  expect(summary.textContent).toContain("Exception Only");
  expect(summary.textContent).toContain("Payments reviewer (one assignee)");
  expect(screen.getByText(/64 lowercase hexadecimal characters/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/Active AI Fill profile hash/), { target: { value: "a".repeat(64) } });
  expect(summary.textContent).toContain("a".repeat(64));
  expect(button("Save draft").disabled).toBe(false);
  fireEvent.click(button("Remove Exception stage 1"));
  expect(button("Save draft").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("shows scope, owner and all ordered manual stages before saving", () => {
  const selected = { ...draft, mode: "multiple" as const, steps: [...draft.steps, { roleId: 4, rule: "all" as const }] };
  render(editor({ policies: [selected], ownDraftKeys: [draft.policyId + ":1"],
    policyOwners: { [draft.policyId + ":1"]: "Policy owner A" } }));
  fireEvent.click(button("Edit draft"));
  const summary = screen.getByRole("region", { name: "Policy summary" });
  expect(summary.textContent).toContain("North · Branch A");
  expect(summary.textContent).toContain("Policy owner A");
  expect(summary.textContent).toContain("Manual Approval · Multiple");
  expect(summary.textContent).toContain("Payments reviewer (one assignee) → Payments reviewer (all assignees)");
  expect(summary.textContent).toContain("No overlap found");
  expect(button("Save draft").disabled).toBe(false);
  fireEvent.change(screen.getByLabelText("Effective from (UTC) *"), { target: { value: "" } });
  expect(summary.textContent).toContain("Choose a date");
  expect(button("Save draft").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("warns about a conflict while the draft can still be saved for correction", () => {
  const conflict = { ...draft, policyId: "other", status: "published" as const };
  render(editor({ policies: [draft, conflict], ownDraftKeys: [draft.policyId + ":1"] }));
  fireEvent.click(button("Edit draft"));
  expect(screen.getByText(/conflicting policy.*other/)).toBeTruthy();
  expect(button("Save draft").disabled).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it("does not retain authority to save after access is revoked", () => {
  const { rerender } = render(editor());
  fireEvent.click(button("New policy"));
  expect(button("Save draft").disabled).toBe(true);
  rerender(editor({ canManage: false }));
  expect(screen.getByText(/policy or your access changed/)).toBeTruthy();
  expect(screen.queryByText("Save draft")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it.each(["branch", "company", "module"])("honors the native module constraint on %s roles", scope => {
  const role = { ...props.roleOptions[0], scope };
  const { rerender } = render(editor({ roleOptions: [{ ...role, moduleCode: "FLEET" }] }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(true);
  expect(screen.getByText(/Choose an available approval role/)).toBeTruthy();
  rerender(editor({ roleOptions: [{ ...role, moduleCode: "HR" }] }));
  expect(button("Publish policy").disabled).toBe(false);
});

it("keeps unsupported report settings visible until explicitly removed", async () => {
  const source = { ...draft, module: "reports", action: "reports.email.send", subtype: "annual",
    conditions: { minEvidenceQuality: 99, documentFamily: "monthly" } };
  render(editor({ policies: [source], ownDraftKeys: [draft.policyId + ":1"] }));
  fireEvent.click(button("Edit draft"));
  expect(screen.queryByRole("combobox", { name: "Branch" })).toBeNull();
  expect(screen.queryByLabelText("Currency code")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Risk" })).toBeNull();
  expect(screen.getByRole("region", { name: "Policy summary" }).textContent).toContain("99");
  expect(button("Save draft").disabled).toBe(true);
  fireEvent.click(button("Use company scope"));
  fireEvent.click(button("Remove unsupported condition · Minimum evidence quality (0–100)"));
  expect(button("Save draft").disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Document family"), { target: { value: "annual" } });
  expect(button("Save draft").disabled).toBe(false);
  reason();
  fireEvent.click(button("Save draft"));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({
    ...source, branchId: null, conditions: { documentFamily: "annual" },
  }, "save", "Annual review", source));
});
