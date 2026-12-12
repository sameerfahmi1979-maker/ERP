// @vitest-environment jsdom
import "./setup";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ERPChildDialogForm } from "@/components/erp/erp-child-dialog-form";
import { ERPCombobox } from "@/components/erp/combobox";
import { MultiSelectCombobox } from "@/components/erp/multi-select-combobox";

afterEach(cleanup);

const options = [{ value: "10", label: "North" }, { value: "20", label: "South" }];

function Branches() {
  const [values, setValues] = useState<(string | number)[]>([]);
  return <MultiSelectCombobox ariaLabel="Branches" required options={options} values={values} onValuesChange={setValues} />;
}

it("clears branch feedback after selection, rechecks removal and preserves other invalid fields", { timeout: 15000 }, async () => {
  const save = vi.fn();
  const ui = render(
    <ERPChildDialogForm open title="Assign role" onOpenChange={() => {}} onSubmit={save}>
      <Branches />
      <input required aria-label="Reason" />
    </ERPChildDialogForm>
  );
  const add = ui.getByRole("button", { name: "Add" });
  await waitFor(() => expect(document.activeElement).toBe(ui.getByRole("button", { name: "Close" })));
  const trigger = ui.getByLabelText("Branches");
  fireEvent.click(add);
  expect(save).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-invalid")).toBe("true");
  expect(ui.getByRole("alert").textContent).toContain("Branches");

  fireEvent.click(trigger);
  fireEvent.click(await ui.findByRole("option", { name: "North" }));
  await waitFor(() => expect(trigger.hasAttribute("aria-invalid")).toBe(false));
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);
  expect(ui.getByRole("alert").textContent).toContain("Reason");
  expect(ui.getByRole("alert").textContent).not.toContain("Branches");
  fireEvent.click(trigger);
  fireEvent.click(ui.getByRole("button", { name: "Remove North" }));
  await waitFor(() => expect(trigger.getAttribute("aria-invalid")).toBe("true"));
  fireEvent.change(ui.getByLabelText("Reason"), { target: { value: "Coverage" } });
  fireEvent.click(add);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(await ui.findByRole("option", { name: "South" }));
  await waitFor(() => expect(ui.queryByRole("alert")).toBeNull());
  fireEvent.click(trigger);
  fireEvent.click(add);
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
});

it("signals each actual edit once and guards unsaved branch choices", async () => {
  const close = vi.fn();
  const changed = vi.fn();
  const ui = render(
    <ERPChildDialogForm open title="Assign role" onOpenChange={close} onSubmit={() => {}}>
      <Branches />
    </ERPChildDialogForm>
  );
  const trigger = ui.getByLabelText("Branches");
  ui.getByRole("dialog").addEventListener("change", changed);
  await waitFor(() => expect(document.activeElement).toBe(ui.getByRole("button", { name: "Close" })));
  fireEvent.click(trigger);
  expect(changed).not.toHaveBeenCalled();
  const north = await ui.findByRole("option", { name: "North" });
  fireEvent.click(north);
  fireEvent.click(north);
  fireEvent.click(await ui.findByRole("option", { name: "South" }));
  fireEvent.click(trigger);
  expect(changed).toHaveBeenCalledTimes(3);
  fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
  expect(close).not.toHaveBeenCalled();
  expect(ui.getByRole("button", { name: "Discard changes" })).toBeTruthy();
});

it.each(["single", "multiple"])("keeps a %s picker search separate from record edits", async kind => {
  const close = vi.fn();
  const ui = render(
    <ERPChildDialogForm open title="Assign role" onOpenChange={close} onSubmit={() => {}}>
      {kind === "multiple" ? <Branches /> :
        <ERPCombobox ariaLabel="Branches" name="branch_id" required options={options} value={null} onValueChange={() => {}} />}
    </ERPChildDialogForm>
  );
  await waitFor(() => expect(document.activeElement).toBe(ui.getByRole("button", { name: "Close" })));
  const trigger = ui.getByLabelText("Branches");
  fireEvent.click(trigger);
  fireEvent.change(await ui.findByPlaceholderText("Search..."), { target: { value: "South" } });
  fireEvent.click(trigger);
  fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledWith(false);
});

it.each(["disabled", "loading"] as const)("prevents badge removal when %s", state => {
  const change = vi.fn();
  const ui = render(<MultiSelectCombobox {...{ [state]: true }} values={["10"]} onValuesChange={change} options={options} />);
  const remove = ui.getByRole("button", { name: "Remove North" });
  fireEvent.click(remove);
  fireEvent.keyDown(remove, { key: "Enter" });
  expect(change).not.toHaveBeenCalled();
});
