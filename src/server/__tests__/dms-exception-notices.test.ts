import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {AuthContext} from '@/lib/rbac/check';
import {readScopeVersion} from '@/lib/reads/scope-version';
import {createAdminClient} from '@/lib/supabase/admin';
import {readBr1ExceptionNotices, saveBr1ExceptionNotices} from '@/server/actions/dms/br1-exception-notices';
import {resolveNotificationRecipients, runNotificationEventBatch, type NotificationEvent} from '@/server/notification-events';

const m = vi.hoisted(() => ({
  mobile: vi.fn(), auth: vi.fn(), context: vi.fn(), settings: vi.fn(), authority: vi.fn(),
  from: vi.fn(), canReview: vi.fn(),
}));
vi.mock('@/lib/rbac/check', () => ({getAuthContext: m.auth, getAuthContextForProfileId: m.context}));
vi.mock('@/lib/supabase/mobile-request', () => ({mobileAccessToken: m.mobile}));
vi.mock('@/lib/supabase/server', () => ({createClient: async () => ({rpc: m.settings})}));
vi.mock('@/lib/supabase/admin', () => ({createAdminClient: () => ({rpc: m.authority, from: m.from})}));
vi.mock('@/server/notification-upload-authority', () => ({notificationUploadReviewAllowed: m.canReview}));

const permissions = ['notifications.view', 'dms.admin', 'dms.review_queue.manage'];
const manager = {
  profile: {
    id: 1, auth_user_id: '00000000-0000-4000-8000-000000000031', avatar_url: null, branch_id: null,
    created_at: "2026-10-01T00:00:00Z", department: null, display_name: null,
    email_confirmed_by_admin_at: null, email_confirmed_by_admin_id: null,
    employee_reference: null, full_name: null, job_title: null, last_admin_updated_at: null,
    last_password_security_action: null, last_password_security_action_at: null,
    last_password_security_action_by: null, manager_user_profile_id: null,
    must_change_password: false, must_change_password_reason: null, notes: null,
    owner_company_id: null, password_changed_at: null, password_reset_sent_at: null,
    password_set_by_admin_at: null, phone: null, preferred_language: null,
    status: "active", timezone: null, updated_at: "2026-10-01T00:00:00Z", user_code: null,
  },
  email: null, roleCodes: [], permissionCodes: permissions,
  accountStatus: 'active', isAccountActive: true,
  globalPermissionCodes: [],
  roleAssignments: [{roleId: 71, roleCode: 'synthetic', ownerCompanyId: 31, branchId: 47, permissionCodes: permissions}],
} satisfies AuthContext;
const owner = {authUserId: manager.profile.auth_user_id, scopeVersion: readScopeVersion(manager)};
const command = {operationId: '00000000-0000-4000-8000-000000000099', expectedRevision: 8, enabled: true};
const current = {
  company: 31, branch: 47, recipient: 'observer@example.invalid', revision: 8, state: 'off',
  canEnable: true, canDisable: false, receipt: null,
};
const confirmed = {
  ...current, revision: 9, state: 'enabled', canEnable: false, canDisable: true,
  receipt: {operationId: command.operationId, revision: 9, enabled: true},
};
const readArgs = {p_enabled: null, p_expected_revision: null, p_operation: null};
const result = (data: unknown) => ({data, error: null});
const event: NotificationEvent = {
  id: 82, event_key: 'synthetic-observer', event_type: 'dms_pipeline_exception_observer',
  source_table: 'dms_review_queue', source_id: 83, actor_id: null, lease_token: '00000000-0000-4000-8000-000000000098',
  source_snapshot: {document_id: null, upload_session_id: 84, pipeline_case_id: 85, pipeline_result_id: 86,
    observer_profile_id: 87, observer_revision: 9},
};

beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockResolvedValue(manager);
  m.settings.mockResolvedValue(result(current));
  m.authority.mockResolvedValue(result(true));
  m.context.mockResolvedValue(manager);
  m.canReview.mockResolvedValue(true);
});

describe('future review exception settings', () => {
  it('reads through the signed-in RPC without accepting a recipient or scope from the caller', async () => {
    expect(await readBr1ExceptionNotices(owner)).toEqual({success: true, data: current});
    expect(m.settings).toHaveBeenCalledExactlyOnceWith('dms_br1_exception_observer_settings', readArgs);
    for (const extra of [{company: 32}, {branch: 48}, {recipient: 'other@example.invalid'}, {profileId: 88}]) {
      expect(await saveBr1ExceptionNotices(owner, {...command, ...extra})).toMatchObject({kind: 'invalid'});
    }
    expect(m.settings).toHaveBeenCalledTimes(1);
    expect(m.authority).not.toHaveBeenCalled();
  });

  it('rejects an obsolete scope, session change, password reset or mobile request before the settings RPC', async () => {
    expect(await readBr1ExceptionNotices({...owner, scopeVersion: 'a'.repeat(64)})).toMatchObject({kind: 'denied'});
    m.auth.mockResolvedValueOnce({...manager, profile: null});
    expect(await saveBr1ExceptionNotices(owner, command)).toMatchObject({kind: 'denied'});
    const forced = {...manager, profile: {...manager.profile, must_change_password: true}};
    m.auth.mockResolvedValueOnce(forced);
    expect(await readBr1ExceptionNotices({...owner, scopeVersion: readScopeVersion(forced)})).toMatchObject({kind: 'denied'});
    m.mobile.mockReturnValueOnce('synthetic');
    expect(await saveBr1ExceptionNotices(owner, command)).toMatchObject({kind: 'denied'});
    expect(m.settings).not.toHaveBeenCalled();
  });

  it('cannot combine two branch grants into one manager assignment', async () => {
    const split = {...manager, roleAssignments: [
      {...manager.roleAssignments[0], permissionCodes: permissions.slice(0, 2)},
      {...manager.roleAssignments[0], branchId: 48, permissionCodes: permissions.slice(2)},
    ]};
    m.auth.mockResolvedValueOnce(split);
    expect(await saveBr1ExceptionNotices({...owner, scopeVersion: readScopeVersion(split)}, command)).toMatchObject({kind: 'denied'});
    expect(m.settings).not.toHaveBeenCalled();
  });

  it.each([{company: 35}, {branch: 48}])('refuses another deployment scope before a change %o', async other => {
    m.settings.mockResolvedValueOnce(result({...current, ...other}));
    const response = await saveBr1ExceptionNotices(owner, command);
    expect(response).toMatchObject({kind: 'denied'});
    expect(JSON.stringify(response)).not.toContain(current.recipient);
    expect(m.settings).toHaveBeenCalledExactlyOnceWith('dms_br1_exception_observer_settings', readArgs);
  });

  it('replays the original operation when a later revision already exists', async () => {
    const later = {...current, revision: 12};
    m.settings.mockResolvedValueOnce(result(later)).mockResolvedValueOnce(result({...later, receipt: confirmed.receipt}));
    expect(await saveBr1ExceptionNotices(owner, command)).toEqual({success: true, data: {...later, receipt: confirmed.receipt}});
    expect(m.settings).toHaveBeenLastCalledWith('dms_br1_exception_observer_settings',
      {p_enabled: true, p_expected_revision: 8, p_operation: command.operationId});
  });

  it.each([
    {receipt: null}, {receipt: {...confirmed.receipt, revision: 10}},
    {receipt: {...confirmed.receipt, operationId: event.lease_token}}, {state: 'off', canEnable: true, canDisable: false},
    {branch: 48}, {recipient: 'other@example.invalid'}, {extra: true},
  ])('treats mismatched acknowledgements as unconfirmed %o', async change => {
    m.settings.mockResolvedValueOnce(result(current)).mockResolvedValueOnce(result({...confirmed, ...change}));
    expect(await saveBr1ExceptionNotices(owner, command)).toMatchObject({kind: 'uncertain'});
  });

  it('does not silently retry an uncertain mutation or disclose a transport error', async () => {
    m.settings.mockResolvedValueOnce(result(current)).mockRejectedValueOnce(new Error('synthetic transport details'));
    const response = await saveBr1ExceptionNotices(owner, command);
    expect(response).toMatchObject({kind: 'uncertain'});
    expect(JSON.stringify(response)).not.toContain('transport details');
    expect(m.settings).toHaveBeenCalledTimes(2);
  });

  it.each([['42501', 'denied'], ['PT409', 'conflict'], ['22023', 'invalid'], ['PGRST202', 'unavailable']])(
    'handles native %s without reporting success', async (code, kind) => {
      m.settings.mockResolvedValueOnce(result(current)).mockResolvedValueOnce({data: null, error: {code}});
      expect(await saveBr1ExceptionNotices(owner, command)).toMatchObject({kind});
    });
});

describe('dedicated exception recipient routing', () => {
  const resolve = (notice = event, options = {}) => resolveNotificationRecipients(notice, createAdminClient(), undefined, options);

  it('discovers a single bound observer and checks current upload access at delivery', async () => {
    expect(await resolve(event, {discoverOnly: true})).toEqual([87]);
    expect(m.context).not.toHaveBeenCalled();
    expect(await resolve(event, {candidateIds: [87]})).toEqual([87]);
    expect(m.authority).toHaveBeenLastCalledWith('f10_br1_exception_observer_recipient', {p_event: 82, p_profile: 87});
    expect(m.context).toHaveBeenCalledExactlyOnceWith(87);
    expect(m.canReview).toHaveBeenCalledExactlyOnceWith(manager, 84);
    expect(m.from).not.toHaveBeenCalled();
  });

  it('rejects wrong sources, forged assignments, other candidates and non-current snapshots without fallback', async () => {
    expect(await resolve({...event, source_table: 'dms_document_events'})).toEqual([]);
    expect(await resolve(event, {candidateIds: [88]})).toEqual([]);
    for (const fields of [{assigned_to: 88}, {document_id: 89}, {observer_revision: 0}, {pipeline_result_id: null}]) {
      expect(await resolve({...event, source_snapshot: {...event.source_snapshot, ...fields}})).toEqual([]);
    }
    expect(m.authority).not.toHaveBeenCalled();
    expect(m.from).not.toHaveBeenCalled();
  });

  it('does not use the role roster if the observer was revoked or upload access was lost', async () => {
    m.authority.mockResolvedValueOnce(result(false));
    expect(await resolve()).toEqual([]);
    expect(m.context).not.toHaveBeenCalled();
    m.canReview.mockResolvedValueOnce(false);
    expect(await resolve()).toEqual([]);
    expect(m.from).not.toHaveBeenCalled();
  });

  it('retries an unavailable native check without recording a delivery', async () => {
    m.authority.mockResolvedValueOnce({data: null, error: {code: '57014'}});
    const record = vi.fn();
    const batch = await runNotificationEventBatch({
      claim: async () => [event], resolve: notice => resolve(notice), plan: async () => [], record, finish: async () => true,
    });
    expect(batch.results).toEqual([{id: event.id, outcome: 'retry'}]);
    expect(record).not.toHaveBeenCalled();
  });
});
