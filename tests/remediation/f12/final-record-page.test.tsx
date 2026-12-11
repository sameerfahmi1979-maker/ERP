import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import Page from "@/app/(protected)/admin/hr/employees/record/[id]/page";

const fixture = vi.hoisted(() => ({
  readDossier: vi.fn(),
  notificationTask: vi.fn(),
}));

vi.mock("@/server/reads/employees", () => ({ readEmployeeDossier: fixture.readDossier }));
vi.mock("next/navigation", () => ({
  redirect: () => { throw Error("DENIED"); },
  notFound: () => { throw Error("NOT_FOUND"); },
}));
vi.mock("next/link", () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/features/messages/entry-points", () => ({ EmployeeMessageLink: () => null }));
vi.mock("@/features/notifications/notification-open", () => ({ NotificationArrival: () => null }));
vi.mock("@/server/notification-task-context", () => ({
  readNotificationTaskContext: fixture.notificationTask,
}));
vi.mock("@/features/hr/employees/employee-workspace-form", () => ({
  EmployeeWorkspaceForm: ({ initialSection, authContext }: {
    initialSection?: string;
    authContext: { permissionCodes: string[] };
  }) => (
    <div data-section={initialSection ?? "default"} data-scope={authContext.permissionCodes.join(",")}>
      EXISTING_FORM
    </div>
  ),
}));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.readDossier.mockResolvedValue({
    status: "available",
    employee: { id: 7 },
    canEdit: false,
    authContext: { permissionCodes: ["hr.employees.view.self"] },
  });
  fixture.notificationTask.mockResolvedValue(null);
});

it.each([{ section: "payroll" }, { tab: "hr-actions" }])(
  "actual record route consumes only allowlisted section hint %j",
  async searchParams => {
    const html = renderToStaticMarkup(await Page({
      params: Promise.resolve({ id: "7" }),
      searchParams: Promise.resolve(searchParams),
    }));
    expect(html).toContain(`data-section="${searchParams.section ?? searchParams.tab}"`);
    expect(html).toContain('data-scope="hr.employees.view.self"');
    expect(html).not.toContain("hr.payroll.manage");
    expect(fixture.readDossier).toHaveBeenCalledWith(7);
  },
);

it.each([{ section: "forbidden" }, { section: ["payroll", "profile"] }])(
  "invalid section does not select another view or bypass record authority",
  async searchParams => {
    const html = renderToStaticMarkup(await Page({
      params: Promise.resolve({ id: "7" }),
      searchParams: Promise.resolve(searchParams),
    }));
    expect(html).toContain('data-section="default"');
    expect(fixture.readDossier).toHaveBeenCalledWith(7);
  },
);

it("record gate still wins over an explicit payroll deep link", async () => {
  fixture.readDossier.mockResolvedValue({ status: "access-denied" });
  await expect(Page({
    params: Promise.resolve({ id: "7" }),
    searchParams: Promise.resolve({ section: "payroll", task: "fixture" }),
  })).rejects.toThrow("DENIED");
  expect(fixture.readDossier).toHaveBeenCalledWith(7);
  expect(fixture.notificationTask).not.toHaveBeenCalled();
});
