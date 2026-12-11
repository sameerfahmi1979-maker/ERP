// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const getStatus = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/server/actions/users/account-security", () => ({ getUserSecurityStatus: getStatus }));

import { SecuritySection } from "@/features/users/user-security-section";

describe("User security projection", () => {
  afterEach(() => { cleanup(); getStatus.mockReset(); });

  it("keeps denied targets out of the lifecycle endpoint", () => {
    render(<SecuritySection userProfileId={42} permitted={false} />);
    expect(screen.getByText(/do not have access/)).toBeTruthy();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it("renders details after an authorized retry and no details for a mismatched result", async () => {
    getStatus.mockResolvedValueOnce({ success: true, data: { user_profile_id: 17, auth_email: "wrong@example.invalid" } });
    getStatus.mockResolvedValueOnce({ success: true, data: { user_profile_id: 42, auth_email: "verified@example.invalid" } });
    render(<SecuritySection userProfileId={42} permitted readOnly />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("wrong@example.invalid")).toBeNull();
    expect(screen.queryByText("Auth Email")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText("verified@example.invalid")).toBeTruthy();
  });

  it("shows controls only after a matching read and clears them when permission is withdrawn", async () => {
    getStatus.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({
      success: true, data: { user_profile_id: 42, auth_email: "authorized@example.invalid", must_change_password: false },
    });
    const ui = render(<SecuritySection userProfileId={42} permitted />);
    expect(screen.queryByText("Admin Security Actions")).toBeNull();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("Not confirmed")).toBeNull();
    expect(screen.queryByText("Admin Security Actions")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText("Admin Security Actions")).toBeTruthy();
    ui.rerender(<SecuritySection userProfileId={42} permitted={false} />);
    expect(screen.queryByText("authorized@example.invalid")).toBeNull();
    expect(screen.queryByText("Admin Security Actions")).toBeNull();
    expect(getStatus).toHaveBeenCalledTimes(2);
  });
});
