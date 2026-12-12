// @vitest-environment jsdom
import { createElement, type ComponentProps, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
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
  module: "dms", action: "dms.document.file", subtype: null,
  mode: "single", conditions: { risk: "high" }, steps: [{ roleId: 4, rule: "one" }],
  effectiveFrom: "2026-10-01T00:00:00+04:00", effectiveUntil: null,
};
const props: ComponentProps<typeof PolicyEditor> = {
  policies: [draft], roleOptions: [{ id: 4, name: "Records reviewer", companyId: 1, scope: "company", moduleCode: null }],
  companyOptions: [{ id: 1, name: "North" }, { id: 2, name: "South" }],
  branchOptions: [{ id: 10, companyId: 1, name: "Branch A" }, { id: 11, companyId: 2, name: "Branch B" }],
  actionOptions: ["dms.document.file"], canManage: true, ownDraftKeys: [], policyOwners: {},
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
  expect(screen.getByText(/Officer filing stays in the DMS approval workflow/)).toBeTruthy();
  fireEvent.click(button("Publish policy"));
  expect(save).not.toHaveBeenCalled();
  reason();
  fireEvent.click(button("Publish policy"));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledExactlyOnceWith(draft, "publish", "Annual review", draft);
  expect(screen.getByText(/Policy published/)).toBeTruthy();
});

it.each([
  { branchId: 11 }, { action: "dms.unknown" }, { steps: [{ roleId: 7, rule: "one" as const }] },
  { companyId: 2, branchId: 11 },
  { companyId: null, branchId: null, inheritGlobal: false },
  { mode: "exception_only" as const, steps: [] },
  { action: null },
  { mode: "automatic" as const, steps: [] },
  { mode: "automatic" as const, steps: [], subtype: "invoice", branchId: null },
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
  fireEvent.click(button("Remove Exception stage 1"));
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

it("permits a complete scoped DMS automation proposal and rejects other automated actions", () => {
  const automatic = { ...draft, mode: "automatic" as const, subtype: "EMIRATES_ID", steps: [],
    conditions: { revision: "a".repeat(64) } };
  const { unmount } = render(editor({ policies: [automatic] }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(false);
  expect(screen.getByText("Automatic approval for qualified files")).toBeTruthy();
  expect(screen.getByText(/independent AI Quality approval and duplicate clearance/)).toBeTruthy();
  unmount();
  render(editor({ policies: [{ ...automatic, module: "hr", action: "hr.leave.decide" }], actionOptions: ["hr.leave.decide"] }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(true);
  expect(screen.queryByText("Automatic approval for qualified files")).toBeNull();
  expect(screen.getByText("Unsupported mode")).toBeTruthy();
  expect(screen.getByText(/No registered action supports/)).toBeTruthy();
});

it.each(["automatic", "exception_only"] as const)("requires a pinned profile before publishing %s", mode => {
  render(editor({ policies: [{ ...draft, mode, subtype: "invoice", steps: [], fallback: draft.steps }] }));
  fireEvent.click(button("Publish"));
  expect(screen.getByText(/Set the document type code to EMIRATES_ID/)).toBeTruthy();
  expect(screen.getByText(/64 lowercase hexadecimal characters/)).toBeTruthy();
  expect(screen.getByText(/L3-scan-unlinked/)).toBeTruthy();
  expect(button("Publish policy").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it.each(["Clear Action", "Clear Module"])("resets unattended approval when the target changes via %s", clear => {
  const automatic = { ...draft, mode: "automatic" as const, subtype: "invoice", steps: [] };
  render(editor({ policies: [automatic], ownDraftKeys: [draft.policyId + ":1"] }));
  fireEvent.click(button("Edit draft"));
  const mode = screen.getByRole("combobox", { name: "Approval mode" });
  expect(mode.textContent).toBe("Automatic approval for qualified files");
  fireEvent.click(button(clear));
  expect(mode.textContent).toBe("Single approval");
  expect(button("Save draft").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("shows the selected branch, owner and exception route before saving a draft", () => {
  const selected = { ...draft, mode: "exception_only" as const, subtype: "EMIRATES_ID", steps: [], fallback: draft.steps };
  render(editor({ policies: [selected], ownDraftKeys: [draft.policyId + ":1"],
    policyOwners: { [draft.policyId + ":1"]: "Policy owner A" } }));
  fireEvent.click(button("Edit draft"));
  const summary = screen.getByRole("region", { name: "Policy summary" });
  expect(summary.textContent).toContain("North · Branch A");
  expect(summary.textContent).toContain("Policy owner A");
  expect(summary.textContent).toContain("Review exceptions only");
  expect(summary.textContent).toContain("Records reviewer (one assignee)");
  expect(summary.textContent).toContain("No overlap found");
  expect(screen.getByText(/64 lowercase hexadecimal characters/)).toBeTruthy();
  expect(button("Save draft").disabled).toBe(false);
  fireEvent.change(screen.getByLabelText(/Active AI Fill profile hash/), { target: { value: "a".repeat(64) } });
  expect(screen.queryByText(/64 lowercase hexadecimal characters/)).toBeNull();
  expect(summary.textContent).toContain("a".repeat(64));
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
  const { rerender } = render(editor({ roleOptions: [{ ...role, moduleCode: "HR" }] }));
  fireEvent.click(button("Publish"));
  expect(button("Publish policy").disabled).toBe(true);
  expect(screen.getByText(/Choose an available approval role/)).toBeTruthy();
  rerender(editor({ roleOptions: [{ ...role, moduleCode: "DMS" }] }));
  expect(button("Publish policy").disabled).toBe(false);
});

it("keeps unsupported unattended conditions visible and blocks publication", () => {
  const policy = { ...draft, mode: "automatic" as const, steps: [], subtype: "EMIRATES_ID",
    conditions: { revision: "b".repeat(64), minEvidenceQuality: 99 } };
  render(editor({ policies: [policy] }));
  fireEvent.click(button("Publish"));
  expect(screen.getByText(/Revision 3 can verify only/)).toBeTruthy();
  expect(button("Publish policy").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});
