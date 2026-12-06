import {beforeEach, expect, it, vi} from 'vitest';
import {cancelDmsRenewalRequest} from '@/server/actions/dms/renewals';

const db = vi.hoisted(() => ({rpc: vi.fn(), from: vi.fn(), allowed: true, revalidate: vi.fn()}));
vi.mock('@/lib/supabase/server', () => ({createClient: async () => ({rpc: db.rpc, from: db.from})}));
vi.mock('@/lib/rbac/check', () => ({
  getAuthContext: async () => ({profile: {id: 1}}),
  hasPermission: () => db.allowed,
}));
vi.mock('next/cache', () => ({revalidatePath: db.revalidate}));
vi.mock('@/server/actions/audit', () => ({logAudit: vi.fn()}));

const input = {requestId: 8, documentId: 3, revision: 4, reason: 'Synthetic request'};
const receipt = {requestId: 8, documentId: 3, revision: 5, eventId: 2, status: 'cancelled', replayed: false};
beforeEach(() => { vi.resetAllMocks(); db.allowed = true; });

it.each([false, true])('confirms the exact atomic receipt, including recovery (%s)', async replayed => {
  const data = {...receipt, replayed};
  db.rpc.mockResolvedValue({data, error: null});
  expect(await cancelDmsRenewalRequest(input)).toEqual({success: true, data});
  expect(db.rpc).toHaveBeenCalledExactlyOnceWith('dms_cancel_desktop_renewal', {
    p_request_id: 8, p_document_id: 3, p_reviewed_revision: 4, p_reason: input.reason,
  });
  expect(db.from).not.toHaveBeenCalled();
  expect(db.revalidate).toHaveBeenCalledTimes(2);
});
it.each([null, {...receipt, documentId: 7}, {...receipt, revision: 4}, {...receipt, requestId: 9}, {...receipt, eventId: 0}])(
  'keeps unmatched or absent evidence unconfirmed', async data => {
    db.rpc.mockResolvedValue({data, error: null});
    expect(await cancelDmsRenewalRequest(input)).toMatchObject({success: false, uncertain: true});
    expect(db.revalidate).not.toHaveBeenCalled();
  },
);
it('preserves a durable receipt when cache refresh is unavailable', async () => {
  db.rpc.mockResolvedValue({data: receipt, error: null});
  db.revalidate.mockImplementation(() => { throw new Error('Synthetic cache failure'); });
  expect(await cancelDmsRenewalRequest(input)).toEqual({success: true, data: receipt});
});
it.each(['42501', 'PT409', '55P03', '23514'])('returns a sanitized definitive refusal for %s', async code => {
  db.rpc.mockResolvedValue({data: null, error: {code, message: 'synthetic implementation detail'}});
  const result = await cancelDmsRenewalRequest(input);
  expect(result.success).toBe(false);
  expect(result.uncertain).toBeFalsy();
  expect(result.error).not.toContain('synthetic implementation detail');
  expect(db.from).not.toHaveBeenCalled();
});
it('retains the exact request on a lost response', async () => {
  db.rpc.mockRejectedValueOnce(new Error('Synthetic disconnect'))
    .mockResolvedValueOnce({data: {...receipt, replayed: true}, error: null});
  expect(await cancelDmsRenewalRequest(input)).toMatchObject({success: false, uncertain: true});
  expect(await cancelDmsRenewalRequest(input)).toMatchObject({success: true, data: {eventId: receipt.eventId, replayed: true}});
  expect(db.rpc.mock.calls[1]).toEqual(db.rpc.mock.calls[0]);
});
it('rejects missing revision and withheld desktop management before dispatch', async () => {
  expect((await cancelDmsRenewalRequest({...input, revision: 0})).success).toBe(false);
  db.allowed = false;
  expect((await cancelDmsRenewalRequest(input)).success).toBe(false);
  expect(db.rpc).not.toHaveBeenCalled();
});
