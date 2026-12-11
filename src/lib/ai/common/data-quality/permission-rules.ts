import type { SupabaseClient } from '@supabase/supabase-js';
import { collectCompletePages } from '@/lib/reads/complete-pages';
import { buildDataQualityFinding } from './finding-builder';

export async function scanPermissionRules(
  supabase: SupabaseClient
): Promise<ReturnType<typeof buildDataQualityFinding>[]> {
  // Use an anti-join so a truncated list of grants can never make a permission look unmapped.
  const unmapped = await collectCompletePages<{ id: number; permission_code: string }>(
    (from, to) => supabase
      .from('permissions')
      .select('id, permission_code, role_permissions!role_permissions_permission_id_fkey()', { count: 'exact' })
      .eq('is_active', true)
      .is('role_permissions', null)
      .order('id')
      .range(from, to),
    { identity: row => row.id }
  );

  return unmapped.map(perm => buildDataQualityFinding({
    rule_code: 'PERMISSION_ACTIVE_WITH_NO_ROLE_MAPPING',
    entity_type: 'permission',
    entity_id: perm.id,
    source_table: 'permissions',
    source_field: 'permission_code',
    title: 'Permission With No Role Mapping',
    description: `Permission "${perm.permission_code}" has no role assigned.`,
    evidence: {
      source: 'permissions',
      permission_code: perm.permission_code,
      issue: 'no_role_mapping',
    },
  }));
}
