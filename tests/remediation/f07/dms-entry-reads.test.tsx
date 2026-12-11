// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";

const state = vi.hoisted(() => ({
  ctx: {} as AuthContext, refresh: vi.fn(), batch: vi.fn(), auto: vi.fn(), intake: vi.fn(),
  types: vi.fn(), defaults: vi.fn(), record: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: state.refresh }),
  redirect: (url: string) => { throw Error(url); },
  notFound: () => { throw Error("missing"); },
}));
vi.mock("@/lib/rbac/check", async () => ({
  ...await import("@/lib/rbac/scope"), getAuthContext: async () => state.ctx,
}));
vi.mock("@/components/erp/page-header", () => ({ ERPPageHeader: () => null }));
vi.mock("@/server/actions/dms/batch-intake", () => ({ isDmsBatchIntakeEnabled: state.batch }));
vi.mock("@/server/actions/dms/ai-intake", () => ({ isDmsAiAutoStartEnabled: state.auto, getAiIntakeSession: state.intake }));
vi.mock("@/server/actions/dms/document-types", () => ({ getDmsDocumentTypes: state.types }));
vi.mock("@/server/actions/dms/documents", () => ({
  getDmsNewDocumentDefaults: state.defaults, getDmsDocumentRecordData: state.record,
}));
vi.mock("@/server/dms-email-open", () => ({ dmsRouteId: Number }));
vi.mock("@/features/notifications/notification-open", () => ({ NotificationArrival: () => null }));
vi.mock("@/features/dms/documents/dms-document-record-form", () => ({ DmsDocumentRecordForm: () => <p>Record form</p> }));
vi.mock("@/features/dms/intake/dms-ai-intake-page-client", () => ({ DmsAiIntakePageClient: () => <p>Intake form</p> }));
vi.mock("@/features/dms/upload/dms-upload-inbox-page-client", () => ({
  DmsUploadInboxPageClient: (props: object) => <output>{JSON.stringify(props)}</output>,
}));

import Inbox from "@/app/(protected)/dms/inbox/page";
import Intake from "@/app/(protected)/dms/intake/[sessionCode]/page";
import NewRecord from "@/app/(protected)/dms/documents/record/new/page";
import RecordPage from "@/app/(protected)/dms/documents/record/[id]/page";
const intake = () => Intake({ params: Promise.resolve({ sessionCode: "SYN" }) });
const inbox = () => Inbox({ searchParams: Promise.resolve({}) });
const record = () => RecordPage({ params: Promise.resolve({ id: "9" }), searchParams: Promise.resolve({}) });
beforeEach(() => {
  vi.resetAllMocks();
  state.ctx = {
    profile: { id: 9, must_change_password: false } as AuthContext["profile"],
    email: null, roleCodes: [], permissionCodes: [], accountStatus: "active", isAccountActive: true,
  };
  state.batch.mockResolvedValue(true);
  state.auto.mockResolvedValue(true);
});
afterEach(cleanup);

it.each([
  ["view", true, false], ["upload", false, true],
] as const)("keeps %s access separate from the other inbox capability", async (permission, canViewInbox, canUpload) => {
  state.ctx.permissionCodes = ["dms.documents." + permission];
  render(await inbox());
  expect(JSON.parse(screen.getByRole("status").textContent!)).toMatchObject({
    canViewInbox, canUpload, canStartAi: false, canAttach: canUpload, autoStartEnabled: false,
  });
  expect(state.auto).not.toHaveBeenCalled();
  expect(state.batch).toHaveBeenCalledTimes(canUpload ? 1 : 0);
});

it("admits a verified Global System assignment with no explicit permission links", async () => {
  state.ctx.roleCodes = ["system_admin"];
  state.ctx.roleAssignments = [{ roleCode: "system_admin", roleId: 1, ownerCompanyId: null, branchId: null, permissionCodes: [] }];
  render(await inbox());
  expect(JSON.parse(screen.getByRole("status").textContent!)).toMatchObject({
    canViewInbox: true, canUpload: true, canStartAi: true, isAdmin: true, autoStartEnabled: true,
  });
  state.ctx.roleAssignments[0].ownerCompanyId = 2;
  await expect(inbox()).rejects.toThrow("/access-denied");
  state.ctx.roleAssignments[0].ownerCompanyId = null;
  state.ctx.isAccountActive = false;
  await expect(inbox()).rejects.toThrow("/access-denied");
});

it.each([["denied", "/access-denied"], ["missing", "missing"]])("handles %s without a catalogue read", async (readFailure, reason) => {
  state.intake.mockResolvedValue({ success: false, readFailure });
  await expect(intake()).rejects.toThrow(reason);
  expect(state.types).not.toHaveBeenCalled();
});
it("keeps approved intake navigation independent of the document type catalogue", async () => {
  state.intake.mockResolvedValue({ success: true, data: { intake_status: "approved", document_id: 42 } });
  await expect(intake()).rejects.toThrow("/dms/documents/record/42");
  expect(state.types).not.toHaveBeenCalled();
});
it.each(["intake", "types", "new", "record", "record defaults"])("offers safe retry on a failed %s read", async failure => {
  const error = { success: false, error: "PRIVATE_BACKEND_MESSAGE" };
  state.ctx.permissionCodes = ["dms.documents.upload", "dms.documents.view"];
  state.intake.mockResolvedValue(failure === "intake" ? error : { success: true, data: {} });
  state.types.mockResolvedValue(error);
  state.defaults.mockResolvedValue(error);
  state.record.mockResolvedValue(failure === "record" ? error : { success: true, data: {} });
  render(await (failure === "new" ? NewRecord({ searchParams: Promise.resolve({}) })
    : failure.startsWith("record") ? record() : intake()));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/PRIVATE_BACKEND_MESSAGE|not found|Record form|Intake form/);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(state.refresh).toHaveBeenCalledOnce();
});
