import type { AuthContext } from '@/lib/rbac/check';
import { hasGlobalPermission } from '@/lib/rbac/scope';
import type { DataQualityPermissionState } from './types';

// These service-role queries span all companies. A grant on one company or
// branch cannot authorize a cross-company scan or finding update.
export function dataQualityPermissions(ctx: AuthContext): DataQualityPermissionState {
  const commonAdmin = hasGlobalPermission(ctx, 'ai.common.admin');
  return {
    canView: commonAdmin || hasGlobalPermission(ctx, 'ai.data_quality.view') || hasGlobalPermission(ctx, 'ai.common.view'),
    canScan: commonAdmin || hasGlobalPermission(ctx, 'ai.data_quality.scan'),
    canReview: commonAdmin || hasGlobalPermission(ctx, 'ai.data_quality.review'),
    canAdmin: hasGlobalPermission(ctx, 'ai.data_quality.admin'),
  };
}
