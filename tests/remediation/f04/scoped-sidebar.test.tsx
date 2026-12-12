// @vitest-environment jsdom
import "../f05/setup";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AppSidebar } from "@/components/layout/app-sidebar";

const openTab = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/hr/time/leave?request=8",
  useRouter: () => ({ prefetch: vi.fn() }),
}));
vi.mock("@/hooks/use-workspace", () => ({ useWorkspace: () => ({ openTab, isHydrated: false }) }));
vi.mock("@/features/messages/entry-points", () => ({ MessagesBadge: () => null }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const search = () => screen.getByRole("textbox", { name: "Find a page in navigation" });
const find = (value: string) => fireEvent.change(search(), { target: { value } });
const links = () => Array.from(document.querySelectorAll("nav button[aria-label]:not([aria-expanded])"), item => item.getAttribute("aria-label"));

it("disambiguates duplicate labels and keeps the approval inbox directly under Overview", () => {
  render(<AppSidebar collapsed={false} onToggle={vi.fn()} isGlobalAdmin />);
  const labels = links();
  expect(labels.length).toBeGreaterThan(120);
  expect(new Set(labels).size).toBe(labels.length);
  expect(labels).toEqual(expect.arrayContaining(["HR Dashboard", "HR Document Browser", "DMS Document Browser", "DMS Notifications", "Admin Notifications"]));
  fireEvent.click(screen.getByRole("button", { name: "Overview" }));
  fireEvent.click(screen.getByRole("button", { name: "Global Approval Center" }));
  expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ route: "/admin/global-approvals" }));
});

it("searches the visible hierarchy and never restores a denied result by clearing the query", () => {
  const props = { onToggle: vi.fn(), permissionCodes: ["hr.leave.view", "hr.leave.manage", "hr.employees.view", "dms.documents.view"],
    restrictedRoutes: ["/admin/hr/document-browser"], approvalInboxAllowed: false };
  const view = render(<AppSidebar {...props} collapsed={false} />);
  find("HR document");
  expect(screen.getByRole("status").textContent).toContain("No matching pages");
  fireEvent.keyDown(search(), { key: "Escape" });
  expect(links()).not.toContain("HR Document Browser");
  expect(links()).not.toContain("Global Approval Center");
  find("attendance requests");
  const leave = screen.getByRole("button", { name: "Leave Requests" });
  expect(leave.getAttribute("aria-current")).toBe("page");
  expect(links()).toEqual(["Leave Requests"]);
  view.rerender(<AppSidebar {...props} collapsed />);
  expect(links()).toContain("Employees");
  expect(links()).not.toContain("Global Approval Center");
  fireEvent.click(screen.getByRole("button", { name: "Expand Overview navigation" }));
  expect(props.onToggle).toHaveBeenCalledOnce();
});

it("shows one destination for template managers without catalogue access", () => {
  render(<AppSidebar collapsed={false} onToggle={vi.fn()} permissionCodes={["reports.manage"]} />);
  expect(links()).toContain("Templates & Branding");
  expect(links()).not.toContain("Report Center");
});
