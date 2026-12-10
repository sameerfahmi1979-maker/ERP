import {z} from 'zod';
import type {AuthContext} from '@/lib/rbac/check';
import {hasGlobalPermission, hasPermissionInScope} from '@/lib/rbac/scope';

const permissions = ['notifications.view', 'dms.admin', 'dms.review_queue.manage'] as const;
type NoticeScope = {company: number; branch: number};

export function canManageBr1ExceptionNotices(context: AuthContext, scope?: NoticeScope) {
  const permits = (company: number, branch: number | null) =>
    permissions.every(code => hasPermissionInScope(context, code, company, branch));
  if (scope) return permits(scope.company, scope.branch);
  // Visibility only. Check the exact scope returned by the authenticated settings RPC
  // before showing a recipient or submitting a change. Never combine sibling grants.
  return permissions.every(code => hasGlobalPermission(context, code)) ||
    !!context.roleAssignments?.some(a => a.ownerCompanyId !== null && permits(a.ownerCompanyId, a.branchId));
}

const revision = z.int().nonnegative();
export const noticeOwner = z.strictObject({authUserId: z.uuid(), scopeVersion: z.string().regex(/^[0-9a-f]{64}$/)});
export type NoticeOwner = z.infer<typeof noticeOwner>;
export const noticeOperation = z.strictObject({
  enabled: z.boolean(), expectedRevision: revision.max(Number.MAX_SAFE_INTEGER - 1), operationId: z.uuid(),
});
export type NoticeOperation = z.infer<typeof noticeOperation>;
export const noticeSnapshot = z.strictObject({
  company: z.int().positive(), branch: z.int().positive(), recipient: z.email(), revision,
  state: z.enum(['off', 'enabled', 'other']), canEnable: z.boolean(), canDisable: z.boolean(),
  receipt: z.strictObject({operationId: z.uuid(), revision, enabled: z.boolean()}).nullable(),
}).refine(({state, canEnable, canDisable}) =>
  canDisable === (state === 'enabled') && (!canEnable || state === 'off'));
export type NoticeSnapshot = z.infer<typeof noticeSnapshot>;
export type NoticeResult =
  | {success: true; data: NoticeSnapshot}
  | {success: false; kind: 'denied' | 'conflict' | 'unavailable' | 'uncertain' | 'invalid'; message: string};
