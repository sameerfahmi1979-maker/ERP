import { beforeEach, expect, it, vi } from 'vitest';
import type { AuthContext } from '@/lib/rbac/check';
import { dataQualityPermissions } from '@/lib/ai/common/data-quality/permissions';
import {
  getDataQualityFindingEvents, getDataQualityFindings, isDataQualityMonitorEnabled,
  reviewDataQualityFinding, runDataQualityScan,
} from './data-quality';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), admin: vi.fn(), scan: vi.fn() }));
vi.mock('@/lib/rbac/check', () => ({ getAuthContext: mocks.auth }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/ai/common/data-quality/scan-engine', () => ({ runDataQualityScan: mocks.scan }));
vi.mock('@/server/actions/audit', () => ({ logAudit: vi.fn() }));

const actor: AuthContext = {
  profile: { id: 1, must_change_password: false } as AuthContext['profile'],
  email: null, isAccountActive: true, accountStatus: 'active',
  roleCodes: ['system_admin'], permissionCodes: ['ai.data_quality.scan', 'ai.data_quality.review', 'ai.common.admin'],
  globalPermissionCodes: ['ai.data_quality.view'],
  roleAssignments: [{ roleId: 1, roleCode: 'system_admin', ownerCompanyId: 1, branchId: null, permissionCodes: [] }],
};
const globalAdmin = { ...actor, roleAssignments: [{ ...actor.roleAssignments![0], ownerCompanyId: null }] };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue(actor);
});

it('does not use labels or scoped grants to run service-role scans and reviews', async () => {
  expect(dataQualityPermissions(actor)).toEqual({ canView: true, canScan: false, canReview: false, canAdmin: false });
  expect((await runDataQualityScan({ dryRun: true })).error).toMatch(/permission/i);
  expect((await reviewDataQualityFinding(7)).success).toBe(false);
  expect(mocks.admin).not.toHaveBeenCalled();
  expect(mocks.scan).not.toHaveBeenCalled();
});

it('preserves explicit global grants and requires a current account', () => {
  expect(dataQualityPermissions({ ...actor, globalPermissionCodes: ['ai.data_quality.review'] }))
    .toEqual({ canView: false, canScan: false, canReview: true, canAdmin: false });
  expect(dataQualityPermissions(globalAdmin)).toEqual({ canView: true, canScan: true, canReview: true, canAdmin: true });
  expect(dataQualityPermissions({ ...globalAdmin, isAccountActive: false }))
    .toEqual({ canView: false, canScan: false, canReview: false, canAdmin: false });
});

it('keeps failed flag reads distinct from a disabled monitor and blocks scans', async () => {
  mocks.auth.mockResolvedValue(globalAdmin);
  const maybeSingle = vi.fn().mockResolvedValueOnce({ data: null, error: null })
    .mockRejectedValueOnce(new Error('connection interrupted')).mockResolvedValue({ error: { code: '42501' } });
  const flag = { from: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(), maybeSingle };
  mocks.admin.mockReturnValue(flag);
  await expect(isDataQualityMonitorEnabled()).resolves.toBe(false);
  await expect(isDataQualityMonitorEnabled()).resolves.toBeNull();
  await expect(isDataQualityMonitorEnabled()).resolves.toBeNull();
  expect((await runDataQualityScan({ dryRun: true })).error).toMatch(/verified/);
  expect(mocks.scan).not.toHaveBeenCalled();
});

it('distinguishes empty findings and history from missing or failed responses', async () => {
  const reads = {
    from: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(), in: vi.fn().mockResolvedValueOnce({ data: [] }).mockResolvedValue({ data: null }),
  };
  mocks.admin.mockReturnValue(reads);
  await expect(getDataQualityFindings()).resolves.toEqual({ data: [], error: null });
  expect((await getDataQualityFindings()).error).toMatch(/could not be loaded/);
  reads.order.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ error: { message: 'private detail' } });
  await expect(getDataQualityFindingEvents(7)).resolves.toEqual({ data: [], error: null });
  expect((await getDataQualityFindingEvents(7)).error).toBe('Finding history could not be loaded.');
});
