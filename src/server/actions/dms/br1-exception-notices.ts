'use server';
import {getAuthContext} from '@/lib/rbac/check';
import {readScopeVersion} from '@/lib/reads/scope-version';
import {mobileAccessToken} from '@/lib/supabase/mobile-request';
import {createClient} from '@/lib/supabase/server';
import {canManageBr1ExceptionNotices, noticeOperation, noticeOwner, noticeSnapshot} from '@/lib/dms/review-queue/br1-exception-notices';
import type {NoticeOperation, NoticeResult} from '@/lib/dms/review-queue/br1-exception-notices';

const denied = {success: false, kind: 'denied', message: 'Refresh with current notification management access.'} as const;
const unavailable = {success: false, kind: 'unavailable', message: 'Exception settings are unavailable. Read the current setting again.'} as const;
const uncertain = {success: false, kind: 'uncertain', message: 'The change is unconfirmed. Recover the original operation to check its receipt.'} as const;

async function settings(owner: unknown, operation: NoticeOperation | null): Promise<NoticeResult> {
  const actor = noticeOwner.safeParse(owner);
  let submitted = false;
  try {
    // The protected web client uses cookies only outside a mobile token context.
    if (!actor.success || mobileAccessToken()) return denied;
    const context = await getAuthContext();
    if (actor.data.authUserId !== context.profile?.auth_user_id || actor.data.scopeVersion !== readScopeVersion(context) ||
        !canManageBr1ExceptionNotices(context)) return denied;
    const client = await createClient();
    async function request(change: NoticeOperation | null): Promise<NoticeResult> {
      const {data, error} = await client.rpc('dms_br1_exception_observer_settings', {
        p_enabled: change?.enabled ?? null, p_expected_revision: change?.expectedRevision ?? null,
        p_operation: change?.operationId ?? null,
      });
      if (error?.code === '42501') return denied;
      if (error?.code === 'PT409') return {success: false, kind: 'conflict', message: 'The setting or recipient changed. Read the current revision before choosing another action.'};
      if (error?.code === '22023') return {success: false, kind: 'invalid', message: 'This operation conflicts with its recorded details. Read the current setting.'};
      if (error?.code === 'PGRST202' || error?.code === '42883') return unavailable;
      if (error) return change ? uncertain : unavailable;
      const parsed = noticeSnapshot.safeParse(data);
      if (!parsed.success) return change ? uncertain : unavailable;
      if (!canManageBr1ExceptionNotices(context, parsed.data)) return change ? uncertain : denied;
      return {success: true, data: parsed.data};
    }

    // The RPC binds the deployment scope and designated recipient. Neither may
    // be supplied by the caller. A replay still goes through the native receipt.
    const current = await request(null);
    if (!current.success) return current;
    if (current.data.receipt !== null) return unavailable;
    if (!operation) return current;

    submitted = true;
    const saved = await request(operation);
    if (!saved.success) return saved;
    const {receipt, company, branch, recipient, revision, state} = saved.data;
    if (company !== current.data.company || branch !== current.data.branch || recipient !== current.data.recipient ||
        !receipt || receipt.operationId !== operation.operationId || receipt.enabled !== operation.enabled ||
        receipt.revision !== operation.expectedRevision + 1 || revision < receipt.revision ||
        (revision === receipt.revision && state !== (operation.enabled ? 'enabled' : 'off'))) return uncertain;
    return saved;
  } catch {
    return submitted ? uncertain : unavailable;
  }
}

export async function readBr1ExceptionNotices(owner: unknown): Promise<NoticeResult> {
  return settings(owner, null);
}

export async function saveBr1ExceptionNotices(owner: unknown, raw: unknown): Promise<NoticeResult> {
  const operation = noticeOperation.safeParse(raw);
  if (!operation.success) return {success: false, kind: 'invalid', message: 'Invalid notification operation.'};
  return settings(owner, operation.data);
}
