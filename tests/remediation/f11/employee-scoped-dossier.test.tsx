// @vitest-environment jsdom
import '../f05/setup';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReadCacheBoundary } from '@/components/layout/read-cache-boundary';
import { WorkspaceUiMemoryProvider } from '@/hooks/use-persistent-ui-state';
import type { AuthContext } from '@/lib/rbac/check';
import { syntheticAuthContext } from '../../performance/fixtures/auth-context';

const state = vi.hoisted(() => ({
  auth: vi.fn(), from: vi.fn(), adminFrom: vi.fn(), rpc: vi.fn(), select: vi.fn(), openTab: vi.fn(),
  workspace: vi.fn(), archive: vi.fn(), task: vi.fn(),
  realtime: undefined as undefined | (() => void),
}));
vi.mock('@/lib/rbac/check', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/rbac/check')>(), getAuthContext: state.auth,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: state.from, rpc: state.rpc }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: state.adminFrom }) }));
vi.mock('@/hooks/use-workspace', () => ({ useWorkspace: () => ({ openTab: state.openTab }) }));
vi.mock('@/hooks/use-workspace-table-state', () => ({
  useWorkspaceTableState: () => ({ search: '', setSearch: vi.fn(), filters: {}, setFilters: vi.fn(), pagination: { pageIndex: 0, pageSize: 25 }, setPagination: vi.fn() }),
}));
vi.mock('@/hooks/realtime/use-realtime-sync', () => ({ useRealtimeSync: ({ onEvent }: { onEvent: () => void }) => { state.realtime = onEvent; } }));
vi.mock('@/hooks/lookups/use-employee-filter-choices', () => ({
  useEmployeeFilterChoices: () => ({ options: [], isError: false, isPending: false, isFetching: false, refetch: vi.fn() }),
}));
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(href); }, notFound: vi.fn() }));
vi.mock('@/features/hr/employees/document-create/hr-document-employee-create-wizard', () => ({ HrDocumentEmployeeCreateWizard: () => null }));
vi.mock('@/features/hr/employees/employee-recovery-inbox', () => ({ EmployeeRecoveryInbox: () => null }));
vi.mock('@/features/hr/employees/employee-archive-dialog', () => ({ EmployeeArchiveDialog: state.archive }));
vi.mock('@/features/hr/employees/employee-workspace-form', () => ({ EmployeeWorkspaceForm: state.workspace }));
vi.mock('@/features/messages/entry-points', () => ({ EmployeeMessageLink: () => null }));
vi.mock('@/features/notifications/notification-open', () => ({ NotificationArrival: () => null }));
vi.mock('@/server/notification-task-context', () => ({ readNotificationTaskContext: state.task }));

import { EmployeesTable } from '@/features/hr/employees/employees-table';
import EmployeeRecordPage from '@/app/(protected)/admin/hr/employees/record/[id]/page';
import { readEmployeeDossier, readEmployees } from '@/server/reads/employees';

function principal(...grants: Array<[number, number | null, ...string[]]>): AuthContext {
  const auth = syntheticAuthContext(grants.flatMap(([, , ...permissions]) => permissions), { owner_company_id: 3, branch_id: 31 });
  return {
    ...auth, globalPermissionCodes: [],
    roleAssignments: grants.map(([ownerCompanyId, branchId, ...permissionCodes], i) => ({
      roleId: i + 1, roleCode: `synthetic-${i + 1}`, ownerCompanyId, branchId, permissionCodes,
    })),
  };
}

function employee(id: number, company: number, branch: number | null, manager: number | null = null) {
  return {
    id, employee_code: `EMP-${id}`, full_name_en: `Employee ${id}`, full_name_ar: null, employee_status: 'active',
    workspace_revision: 1, owner_company_id: company, branch_id: branch, reporting_manager_id: manager,
    nationality: null, owner_company: null, department: null, designation: null,
  };
}

function query(reply: { data: unknown; error?: unknown; count?: number }) {
  const builder = {
    select: (fields: string) => { state.select(fields); return builder; },
    eq: () => builder, is: () => builder, order: () => builder, range: async () => ({ error: null, ...reply }),
    single: async () => ({ error: null, ...reply }), maybeSingle: async () => ({ error: null, ...reply }),
  };
  return builder;
}

const view = 'hr.employees.view';
const update = 'hr.employees.update';
const archive = 'hr.employees.archive';
const medical = 'hr.medical.view';
const identity = { authUserId: 'synthetic-1', scopeVersion: 'employee-scoped-dossier' };

beforeEach(() => {
  vi.resetAllMocks();
  state.auth.mockResolvedValue(principal([3, 31, view]));
  state.workspace.mockReturnValue(<div>Mounted employee dossier</div>);
  state.archive.mockReturnValue(<div>Mounted archive dialog</div>);
  state.rpc.mockResolvedValue({ data: 'A+', error: null });
  state.from.mockReturnValue(query({ data: employee(1, 3, 31) }));
  state.adminFrom.mockImplementation(table => table === 'erp_user_employee_links'
    ? query({ data: { employee_id: 7 } })
    : query({ data: { id: 7, owner_company_id: 3, branch_id: 31 } }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('renders row actions only with matching write grants from the same authorized counted read', async () => {
  const auth = principal(
    [3, null, view], [3, 31, view, update, archive], [4, 41, view], [5, 51, view, archive],
    [6, 61, view, archive, 'hr.employee_profile.manage'],
  );
  const rows = [employee(1, 3, 31), employee(2, 3, 32), employee(3, 4, 41), employee(4, 5, 51), employee(5, 6, 61)];
  state.from.mockReturnValue(query({ data: rows, count: rows.length }));
  const result = await readEmployees({}, auth);
  expect(result.data?.rows.map(row => row.actions)).toEqual([
    { edit: true, archive: true }, { edit: false, archive: false }, { edit: false, archive: false },
    { edit: false, archive: false }, { edit: false, archive: true },
  ]);
  expect(result.data?.totalCount).toBe(rows.length);
  expect(result.data?.rows.every(row => !('owner_company_id' in row) && !('branch_id' in row))).toBe(true);
  expect(state.select.mock.calls[0][0]).not.toMatch(/blood_group|banking|salary/);
  expect(state.rpc).not.toHaveBeenCalled();
  expect(state.adminFrom).not.toHaveBeenCalled();
  render(<ReadCacheBoundary {...identity}><WorkspaceUiMemoryProvider>
    <EmployeesTable initialReadIdentity={identity} initialRows={result.data!.rows} initialTotal={rows.length} initialUpdatedAt={Date.now()} authContext={auth} />
  </WorkspaceUiMemoryProvider></ReadCacheBoundary>);
  const row = (id: number) => within(screen.getByRole('row', { name: new RegExp(`Employee ${id}\\b`) }));
  expect(row(1).getByRole('button', { name: 'View' })).toBeTruthy();
  fireEvent.click(row(1).getByRole('button', { name: 'Edit' }));
  expect(state.openTab).toHaveBeenCalledWith(expect.objectContaining({ route: '/admin/hr/employees/record/1?mode=edit' }));
  for (const id of [2, 3, 4]) {
    expect(row(id).getByRole('button', { name: 'View' })).toBeTruthy();
    expect(row(id).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(row(id).queryByRole('button', { name: 'Archive' })).toBeNull();
  }
  expect(row(5).queryByRole('button', { name: 'Edit' })).toBeNull();
  fireEvent.click(row(5).getByRole('button', { name: 'Archive' }));
  expect(screen.getByText('Mounted archive dialog')).toBeTruthy();
  expect(state.archive.mock.calls[0][0].employee.id).toBe(5);
  expect(state.archive.mock.calls[0][0].recordRead).toEqual({ status: 'current' });
});

it('updates the already-open archive with the current Employee read and exact revision', async () => {
  const auth = principal([3, 31, view, update, archive]);
  state.from.mockReturnValue(query({ data: [employee(1, 3, 31)], count: 1 }));
  const read = await readEmployees({}, auth);
  const rows = read.data!.rows;
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: false }, { status: 422 }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { rows: [{ ...rows[0], workspace_revision: 2 }], totalCount: 1, page: 1, pageSize: 25 } }));
  vi.stubGlobal('fetch', fetch);
  render(<ReadCacheBoundary {...identity}><WorkspaceUiMemoryProvider>
    <EmployeesTable initialReadIdentity={identity} initialRows={rows} initialTotal={1} initialUpdatedAt={Date.now()} authContext={auth} />
  </WorkspaceUiMemoryProvider></ReadCacheBoundary>);
  fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
  expect(state.archive.mock.lastCall?.[0].recordRead).toEqual({ status: 'current' });
  await act(async () => { state.realtime!(); });
  await screen.findByText('Employee records could not be loaded.');
  await waitFor(() => expect(state.archive.mock.lastCall?.[0].recordRead.status).toBe('unavailable'));
  expect(screen.getByText('Mounted archive dialog')).toBeTruthy();
  await act(async () => { state.archive.mock.lastCall?.[0].recordRead.retry(); });
  await waitFor(() => expect(state.archive.mock.lastCall?.[0].recordRead.status).toBe('changed'));
  expect(state.archive.mock.lastCall?.[0].employee.workspace_revision).toBe(1);
});

it('does not convert relational write grants or malformed scope fields into base update or archive', async () => {
  const auth = principal([3, null, `${view}.self`, `${update}.self`, `${archive}.self`], [3, 31, update, archive]);
  state.from.mockReturnValue(query({ data: [employee(7, 3, 32), { ...employee(8, 3, null), branch_id: undefined }], count: 2 }));
  const result = await readEmployees({}, auth);
  expect(result.data?.rows.map(row => row.actions)).toEqual([{ edit: false, archive: false }, { edit: false, archive: false }]);
});

it.each(['missing', 'denied'] as const)('uses the same privacy-safe state for %s records', async outcome => {
  state.from.mockReturnValue(query({ data: outcome === 'missing' ? null : employee(1, 3, 32) }));
  render(await EmployeeRecordPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({ section: 'documents' }) }));
  expect(screen.getByText('Employee unavailable')).toBeTruthy();
  expect(screen.queryByText('Try loading again')).toBeNull();
  expect(state.workspace).not.toHaveBeenCalled();
  expect(state.rpc).not.toHaveBeenCalled();
});

it('keeps an authorized record target and section on provider failure without disclosing failure details', async () => {
  state.from.mockReturnValue(query({ data: null, error: { code: '08006', message: 'Synthetic private provider detail' } }));
  render(await EmployeeRecordPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({ mode: 'edit', section: 'documents' }) }));
  expect(screen.getByRole('alert').textContent).toContain('Employee record could not be loaded');
  const link = screen.getByRole('link', { name: 'Try loading again' });
  const href = new URL(link.getAttribute('href')!, 'https://synthetic.invalid');
  expect(href.pathname).toBe('/admin/hr/employees/record/1');
  expect(href.searchParams.get('section')).toBe('documents');
  expect(href.searchParams.get('mode')).toBe('edit');
  expect(document.body.textContent).not.toContain('Synthetic private provider detail');
  expect(state.workspace).not.toHaveBeenCalled();
});

it('offers the same record retry when session verification is unavailable, before touching employee data', async () => {
  state.auth.mockRejectedValue(new Error('Synthetic auth outage'));
  render(await EmployeeRecordPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({ tab: 'audit' }) }));
  expect(screen.getByRole('link', { name: 'Try loading again' }).getAttribute('href')).toBe('/admin/hr/employees/record/1?tab=audit');
  expect(state.from).not.toHaveBeenCalled();
  expect(state.rpc).not.toHaveBeenCalled();
});

it('opens a view-only employee in view mode and masks unrelated company and sibling medical grants', async () => {
  state.auth.mockResolvedValue(principal([3, 31, view], [3, 32, medical, update], [4, null, medical, update]));
  render(await EmployeeRecordPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({ mode: 'edit', tab: 'profile' }) }));
  expect(state.workspace.mock.calls[0][0]).toMatchObject({
    initialSection: 'profile', mode: 'view', employee: { id: 1, blood_group: null }, authContext: { permissionCodes: [view] },
  });
  expect(state.rpc).not.toHaveBeenCalled();
  expect(state.select.mock.calls[0][0]).not.toContain('blood_group');
});

it('checks self and direct reports without treating a sibling branch or a self-managed record as team scope', async () => {
  state.auth.mockResolvedValue(principal([3, 31, `${view}.self`, `${view}.team`, `${medical}.team`]));
  state.from.mockReturnValueOnce(query({ data: employee(7, 3, 31, 7) }))
    .mockReturnValueOnce(query({ data: employee(8, 3, 31, 7) }))
    .mockReturnValueOnce(query({ data: employee(9, 3, 32, 7) }));
  expect(await readEmployeeDossier(7)).toMatchObject({ status: 'available', employee: { blood_group: null } });
  expect(await readEmployeeDossier(8)).toMatchObject({ status: 'available', employee: { blood_group: 'A+' } });
  expect(await readEmployeeDossier(9)).toEqual({ status: 'unavailable' });
  expect(state.rpc).toHaveBeenCalledExactlyOnceWith('f03_employee_blood_group', { employee_id: 8 });
});

it('does not expose a relational dossier when linked identity cannot be verified', async () => {
  state.auth.mockResolvedValue(principal([3, 31, `${view}.team`, `${medical}.team`]));
  state.from.mockReturnValue(query({ data: employee(8, 3, 31, 7) }));
  state.adminFrom.mockReturnValue(query({ data: null, error: { code: '08006' } }));
  expect(await readEmployeeDossier(8)).toEqual({ status: 'retryable' });
  expect(state.rpc).not.toHaveBeenCalled();
});

it('retains the authorized profile when the exact medical projection fails', async () => {
  state.auth.mockResolvedValue(principal([3, 31, view, medical, update]));
  state.rpc.mockRejectedValue(new Error('Synthetic private medical details'));
  render(await EmployeeRecordPage({ params: Promise.resolve({ id: '1' }), searchParams: Promise.resolve({ mode: 'edit' }) }));
  expect(state.workspace.mock.calls[0][0]).toMatchObject({
    mode: 'edit', employee: { id: 1, blood_group: null, medical_field_unavailable: true },
  });
  expect(document.body.textContent).not.toContain('Synthetic private medical details');
});

it.each(['system_admin', 'group_admin'])('retains ordinary global %s access without granting medical records by role name', async roleCode => {
  const auth = {...syntheticAuthContext(), roleCodes: [roleCode], roleAssignments: [
    {roleCode, roleId: 1, ownerCompanyId: null, branchId: null, permissionCodes: []},
  ]};
  state.from.mockReturnValueOnce(query({data: [employee(1, 3, 31), employee(2, 4, null)], count: 2}));
  const list = await readEmployees({}, auth);
  expect(list.data?.rows.map(row => row.actions)).toEqual([{edit: true, archive: true}, {edit: true, archive: true}]);
  expect(await readEmployeeDossier(1, auth)).toMatchObject({status: 'available', canEdit: true, employee: {blood_group: null}});
  expect(state.rpc).not.toHaveBeenCalled();
  expect(state.adminFrom).not.toHaveBeenCalled();
});
it.each(['system_admin', 'group_admin'])('requires employee view and medical access together for %s', async roleCode => {
  const admin = {roleCode, roleId: 1, ownerCompanyId: null, branchId: null, permissionCodes: [view]};
  const medicalOnly = {roleCode: 'medical', roleId: 2, ownerCompanyId: 3, branchId: 31, permissionCodes: [medical]};
  const auth = {...syntheticAuthContext([view, medical]), roleCodes: [roleCode, 'medical'], roleAssignments: [admin, medicalOnly]};
  expect(await readEmployeeDossier(1, auth)).toMatchObject({status: 'available', canEdit: true, employee: {blood_group: null}});
  expect(state.rpc).not.toHaveBeenCalled();
  const combined = {...auth, roleAssignments: [{...admin, permissionCodes: [view, medical]}]};
  expect(await readEmployeeDossier(1, combined)).toMatchObject({status: 'available', canEdit: true, employee: {blood_group: 'A+'}});
  expect(state.rpc).toHaveBeenCalledExactlyOnceWith('f03_employee_blood_group', { employee_id: 1 });
  expect(state.adminFrom).not.toHaveBeenCalled();
});
it('keeps scoped grants separate when a second role has no employee view', async () => {
  const auth = principal([3, 31, view], [3, 31, update, archive, medical]);
  state.from.mockReturnValueOnce(query({data: [employee(1, 3, 31)], count: 1}));
  expect((await readEmployees({}, auth)).data?.rows[0].actions).toEqual({edit: false, archive: false});
  expect(await readEmployeeDossier(1, auth)).toMatchObject({status: 'available', canEdit: false, employee: {blood_group: null}});
  expect(state.rpc).not.toHaveBeenCalled();
});
