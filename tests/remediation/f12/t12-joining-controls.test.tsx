// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CandidateJoiningControls } from "@/features/hr/recruitment/candidate-joining-controls";
import { recruitmentLifecycleRequest } from "@/lib/hr/recruitment-lifecycle-contract";
import type { AuthContext } from "@/lib/rbac/check";
import type { CandidateRow } from "@/server/actions/hr/recruitment";

const submit = vi.hoisted(() => vi.fn());
vi.mock("@/features/hr/recruitment/use-recruitment-lifecycle", () => ({
  useRecruitmentLifecycle: () => ({
    submit, startNew: () => true, isCurrent: () => true, busy: false, pending: null, blocked: false,
  }),
}));

afterEach(() => { cleanup(); submit.mockReset(); });

function mount() {
  const client = new QueryClient();
  const auth = { roleCodes: [], permissionCodes: ["hr.employment.lifecycle.manage"] } as unknown as AuthContext;
  const candidate = { id: 72, workspace_revision: 10, joining_status: "in_progress" } as CandidateRow;
  const view = (admitted: boolean) => (
    <QueryClientProvider client={client}>
      <CandidateJoiningControls candidate={candidate} authContext={auth} admitted={admitted} />
    </QueryClientProvider>
  );
  const { rerender } = render(view(true));
  return (admitted: boolean) => rerender(view(admitted));
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const reason = () => screen.getByLabelText<HTMLTextAreaElement>("Decision reason / acceptance evidence");
const changeDate = () => fireEvent.change(screen.getByLabelText("Actual joining date"), { target: { value: "2026-12-08" } });

it("requires the actual joining date, preserves evidence on an admission pause and submits only the reviewed revision", async () => {
  const admit = mount();
  expect(button("Complete joining").disabled).toBe(true);
  changeDate();
  fireEvent.click(button("Complete joining"));
  expect(button("Save").disabled).toBe(true);
  fireEvent.change(reason(), { target: { value: "Arrival confirmed" } });
  admit(false);
  fireEvent.click(button("Save"));
  await waitFor(() => expect(button("Save").disabled).toBe(false));
  expect(submit).not.toHaveBeenCalled();
  expect(reason().value).toBe("Arrival confirmed");
  admit(true);
  submit.mockResolvedValueOnce({ success: false, error: "Unavailable" });
  fireEvent.click(button("Save"));
  await waitFor(() => expect(button("Save").disabled).toBe(false));
  expect(reason().value).toBe("Arrival confirmed");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(recruitmentLifecycleRequest.parse(submit.mock.calls[0][0])).toEqual({
    kind: "joining", candidateId: 72, id: 72, revision: "10", action: "finish",
    values: { actual_joining_date: "2026-12-08" }, reason: "Arrival confirmed",
  });
});

it("requires fresh evidence for the next decision after the previous save closed the dialog", async () => {
  submit.mockResolvedValueOnce({ success: true });
  mount();
  changeDate();
  fireEvent.click(button("Complete joining"));
  fireEvent.change(reason(), { target: { value: "Arrival confirmed" } });
  fireEvent.click(button("Save"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(button("cancel"));
  expect(reason().value).toBe("");
  expect(button("Save").disabled).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});
