import {spawnSync} from 'node:child_process';
import {expect, it, vi} from 'vitest';
import {cancelDmsRenewalRequest} from '@/server/actions/dms/renewals';

vi.mock('next/cache', () => ({revalidatePath: vi.fn()}));
vi.mock('@/server/actions/audit', () => ({logAudit: vi.fn()}));
vi.mock('@/lib/rbac/check', () => ({
  getAuthContext: async () => ({profile: {id: 1}}),
  hasPermission: () => true,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    async rpc(name: string, args: Record<string, unknown>) {
      if (name !== 'dms_cancel_desktop_renewal') throw new Error('Unexpected database call');
      const bridge = spawnSync(process.env.PYTHON ?? 'python', ['-B', 'tests/remediation/f07/desktop-renewal-cancel-native.py', '--rpc'], {
        input: JSON.stringify(args), encoding: 'utf8', timeout: 12000,
      });
      if (bridge.status !== 0) throw new Error('The local PostgreSQL fixture is unavailable');
      return JSON.parse(bridge.stdout);
    },
  }),
}));

it('reports the native result and recovers its event through the desktop server action', async () => {
  const row = Number(process.env.DMS_CANCEL_TEST_REQUEST ?? 18);
  const input = {requestId: row, documentId: 1, revision: 1, reason: 'Synthetic call-through'};
  const first = await cancelDmsRenewalRequest(input);
  if (process.env.DMS_CANCEL_TEST_EXPECT_DENIAL === '1') {
    expect(first).toEqual({success: false, error: 'Permission denied'});
    return;
  }
  expect(first).toMatchObject({success: true, data: {requestId: row, documentId: 1, revision: 2, status: 'cancelled', replayed: false}});
  expect(first.data?.eventId).toBeGreaterThan(0);
  const retry = await cancelDmsRenewalRequest(input);
  expect(retry).toEqual({success: true, data: {...first.data, replayed: true}});
  expect(await cancelDmsRenewalRequest({...input, documentId: 4})).toEqual({success: false, error: 'Permission denied'});
});
