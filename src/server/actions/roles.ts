"use server";

import "server-only";

import { createClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { getAuthContext, hasGlobalPermission, hasPermission, hasPermissionInScope, isGlobalAdmin, assertAccountActive } from "@/lib/rbac/check";
import { revalidatePath } from "next/cache";
import { logAudit, createAuditDiff } from "@/server/actions/audit";
import { sanitizeServerActionError } from "@/lib/audit/sanitizers";
import { batchSafeAuthMetadata } from "@/lib/users/auth-metadata";
import { permissionModuleGroup } from "@/lib/rbac/permission-taxonomy";
import { administratorScope, inheritsAdministratorPermission } from "@/lib/rbac/administrator-policy";
import { readAllPages } from "@/server/reads/all-pages";
import { hrReadIdentity } from "@/lib/reads/hr-read-identity";
import type { Permission, Role } from "@/types/domain";
import {
  createRoleSchema,
  updateRoleSchema,
  cloneRoleSchema,
  type CreateRoleInput,
  type UpdateRoleInput,
  type CloneRoleInput,
} from "@/features/roles/role-schema";

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// READ
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function getRoleById(id: number): Promise<ActionResult<Role>> {
  try {
    const ctx = await getAuthContext();
    if (!hasGlobalPermission(ctx, "roles.view")) {
      return { success: false, error: "You do not have permission to view roles" };
    }
    if (!Number.isSafeInteger(id) || id <= 0) return { success: false, error: "Role not found." };
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("roles")
      .select("*")
      .eq("id", id)
      .single();
    if (error) { logger.error("getRoleById error", error); return { success: false, error: "Role could not be loaded." }; }
    if (!data) return { success: false, error: "Role not found" };
    return { success: true, data };
  } catch (error) {
    logger.error("getRoleById exception", error);
    return { success: false, error: "Role could not be loaded." };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// CREATE
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function createRole(input: CreateRoleInput): Promise<ActionResult<{ id: number }>> {
  try {
    const validated = createRoleSchema.parse(input);
    const ctx = await getAuthContext();
    assertAccountActive(ctx);

    if (!hasGlobalPermission(ctx, "roles.manage")) {
      await logAudit({
        module_code: "roles", entity_name: "roles", entity_id: 0,
        entity_reference: "new_role", action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "createRole", required_permission: "roles.manage" },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();

    // USERS.3 â€” force all new roles to be custom, never system
    const dataToInsert = {
      role_code: validated.role_code,
      role_name: validated.role_name,
      display_name: validated.display_name || null,
      description: validated.description || null,
      role_category: validated.role_category || null,
      role_level: validated.role_level || null,
      is_assignable: validated.is_assignable ?? true,
      notes: validated.notes || null,
      is_active: validated.is_active ?? true,
      is_system_role: false, // always custom â€” never allow client to set
    };

    const { data, error } = await supabase
      .from("roles")
      .insert(dataToInsert)
      .select("id, role_code")
      .single();

    if (error) {
      logger.error("createRole error", error);
      return { success: false, error: error.message };
    }

    await logAudit({
      module_code: "roles",
      entity_name: "roles",
      entity_id: data.id,
      entity_reference: data.role_code,
      action: "ROLE_CREATED",
      new_values: {
        role_code: dataToInsert.role_code,
        role_name: dataToInsert.role_name,
        role_category: dataToInsert.role_category,
        is_assignable: dataToInsert.is_assignable,
        is_system_role: false,
      },
    });

    revalidatePath("/admin/roles");
    return { success: true, data: { id: data.id } };
  } catch (error) {
    logger.error("createRole exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// UPDATE
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function updateRole(input: UpdateRoleInput): Promise<ActionResult> {
  try {
    const validated = updateRoleSchema.parse(input);
    const { id, ...updates } = validated;
    const ctx = await getAuthContext();
    assertAccountActive(ctx);

    if (!hasGlobalPermission(ctx, "roles.manage")) {
      await logAudit({
        module_code: "roles", entity_name: "roles", entity_id: id,
        entity_reference: `role-${id}`, action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "updateRole", required_permission: "roles.manage", target_entity_id: id },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();
    const { data: oldData } = await supabase.from("roles").select("*").eq("id", id).single();

    if (!oldData) return { success: false, error: "Role not found" };

    // USERS.3 â€” system roles: only global admin may edit
    if (oldData.is_system_role && !isGlobalAdmin(ctx)) {
      return { success: false, error: "System roles can only be modified by a global administrator." };
    }
    if (oldData.role_code === "system_admin" && updates.is_active === false) return { success: false, error: "The system administrator role cannot be deactivated." };

    // Never allow role_code or is_system_role mutation
    const dataToUpdate: Record<string, unknown> = {};
    if (updates.role_name !== undefined) dataToUpdate.role_name = updates.role_name;
    if (updates.display_name !== undefined) dataToUpdate.display_name = updates.display_name === "" ? null : updates.display_name;
    if (updates.description !== undefined) dataToUpdate.description = updates.description === "" ? null : updates.description;
    if (updates.role_category !== undefined) dataToUpdate.role_category = updates.role_category === "" ? null : updates.role_category;
    if (updates.role_level !== undefined) dataToUpdate.role_level = updates.role_level === "" ? null : updates.role_level;
    if (updates.is_assignable !== undefined) {
      // system_admin assignability should not be changed to false
      if (oldData.role_code === "system_admin" && updates.is_assignable === false) {
        await logAudit({
          module_code: "roles", entity_name: "roles", entity_id: id,
          entity_reference: oldData.role_code, action: "LAST_ADMIN_GUARD_TRIGGERED",
          new_values: { target_role_code: "system_admin", attempted_action: "set_is_assignable_false", reason: "system_admin_must_remain_assignable" },
        }).catch(() => {});
        return { success: false, error: "The system_admin role must always remain assignable." };
      }
      dataToUpdate.is_assignable = updates.is_assignable;
    }
    if (updates.notes !== undefined) dataToUpdate.notes = updates.notes === "" ? null : updates.notes;
    if (updates.is_active !== undefined) dataToUpdate.is_active = updates.is_active;

    if (Object.keys(dataToUpdate).length === 0) {
      return { success: true }; // nothing to update
    }

    const { error } = await supabase.from("roles").update(dataToUpdate).eq("id", id);

    if (error) {
      logger.error("updateRole error", error);
      return { success: false, error: error.message };
    }

    const { old_values, new_values } = createAuditDiff(oldData, { ...oldData, ...dataToUpdate });

    await logAudit({
      module_code: "roles",
      entity_name: "roles",
      entity_id: id,
      entity_reference: oldData.role_code,
      action: "ROLE_UPDATED",
      old_values,
      new_values,
    });

    revalidatePath("/admin/roles");
    return { success: true };
  } catch (error) {
    logger.error("updateRole exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// DELETE
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function deleteRole(id: number): Promise<ActionResult> {
  try {
    const ctx = await getAuthContext();
    assertAccountActive(ctx);

    if (!hasGlobalPermission(ctx, "roles.manage")) {
      await logAudit({
        module_code: "roles", entity_name: "roles", entity_id: id,
        entity_reference: `role-${id}`, action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "deleteRole", required_permission: "roles.manage", target_entity_id: id },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();
    const { data: oldData } = await supabase.from("roles").select("*").eq("id", id).single();

    if (!oldData) return { success: false, error: "Role not found" };

    if (oldData.is_system_role) {
      return { success: false, error: "System roles cannot be deleted. Deactivate instead." };
    }

    const { error } = await supabase.from("roles").delete().eq("id", id);

    if (error) {
      logger.error("deleteRole error", error);
      return {
        success: false,
        error: error.message.includes("violates foreign key constraint")
          ? "Cannot delete role with existing assignments. Deactivate instead."
          : error.message,
      };
    }

    await logAudit({
      module_code: "roles",
      entity_name: "roles",
      entity_id: id,
      entity_reference: oldData.role_code,
      action: "ROLE_DELETED",
      old_values: { role_code: oldData.role_code, role_name: oldData.role_name },
    });

    revalidatePath("/admin/roles");
    return { success: true };
  } catch (error) {
    logger.error("deleteRole exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// STATUS
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function updateRoleStatus(id: number, isActive: boolean): Promise<ActionResult> {
  try {
    const ctx = await getAuthContext();
    assertAccountActive(ctx);

    if (!hasGlobalPermission(ctx, "roles.manage")) {
      await logAudit({
        module_code: "roles", entity_name: "roles", entity_id: id,
        entity_reference: `role-${id}`, action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "updateRoleStatus", required_permission: "roles.manage", target_entity_id: id },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();
    const { data: oldData } = await supabase.from("roles").select("*").eq("id", id).single();

    if (!oldData) return { success: false, error: "Role not found" };

    // USERS.3 â€” never deactivate system_admin role
    if (oldData.role_code === "system_admin" && !isActive) {
      await logAudit({
        module_code: "roles", entity_name: "roles", entity_id: id,
        entity_reference: "system_admin", action: "LAST_ADMIN_GUARD_TRIGGERED",
        new_values: { target_role_code: "system_admin", attempted_action: "deactivate_role", reason: "system_admin_role_cannot_be_deactivated" },
      }).catch(() => {});
      return { success: false, error: "The system_admin role cannot be deactivated. Doing so would lock out all administrators." };
    }

    // System roles: only global admin may change status
    if (oldData.is_system_role && !isGlobalAdmin(ctx)) {
      return { success: false, error: "System role status can only be changed by a global administrator." };
    }

    const { error } = await supabase
      .from("roles")
      .update({ is_active: isActive })
      .eq("id", id);

    if (error) {
      logger.error("updateRoleStatus error", error);
      return { success: false, error: error.message };
    }

    await logAudit({
      module_code: "roles",
      entity_name: "roles",
      entity_id: id,
      entity_reference: oldData.role_code,
      action: "ROLE_STATUS_CHANGED",
      old_values: { is_active: oldData.is_active },
      new_values: { is_active: isActive },
    });

    revalidatePath("/admin/roles");
    return { success: true };
  } catch (error) {
    logger.error("updateRoleStatus exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// CLONE
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function cloneRole(
  sourceRoleId: number,
  input: CloneRoleInput,
): Promise<ActionResult<{ id: number; role_code: string }>> {
  try {
    const validated = cloneRoleSchema.parse(input);
    const ctx = await getAuthContext();
    assertAccountActive(ctx);

    if (!hasGlobalPermission(ctx, "roles.manage")) {
      await logAudit({
        module_code: "roles", entity_name: "roles", entity_id: sourceRoleId,
        entity_reference: `clone-role-${sourceRoleId}`, action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "cloneRole", required_permission: "roles.manage", source_role_id: sourceRoleId },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();

    if (!Number.isSafeInteger(sourceRoleId) || sourceRoleId <= 0) return { success: false, error: "Invalid source role" };
    // Role, permissions and audit commit together; any failure rolls back all three.
    const { data: newRole, error } = await supabase.rpc("f03_clone_role", { source_id: sourceRoleId, details: validated });
    if (error || !newRole) return { success: false, error: "Role cloning did not complete. Reload the roles list before retrying." };

    revalidatePath("/admin/roles");
    return { success: true, data: { id: newRole.id, role_code: newRole.role_code } };
  } catch (error) {
    logger.error("cloneRole exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// ASSIGNED USERS â€” USERS.3: fix assigned_at bug, add assigned_by, email
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type AssignedUserRow = {
  user_role_id: number;
  user_profile_id: number;
  user_code: string | null;
  full_name: string | null;
  display_name: string | null;
  email: string | null;
  status: string | null;
  owner_company_id: number | null;
  branch_id: number | null;
  company_code: string | null;
  company_name: string | null;
  branch_code: string | null;
  branch_name: string | null;
  scope_label: string;
  assigned_at: string;
  assigned_by_name: string | null;
  is_active: boolean;
  can_open_user: boolean;
  can_remove_assignment: boolean;
};

type ReadPageByIds<T> = (
  ids: number[],
  from: number,
  to: number,
) => PromiseLike<{ data: T[] | null; count: number | null; error: unknown }>;

async function readRoleReferences<T extends { id: number }>(
  ids: (number | null)[],
  read: ReadPageByIds<T>,
): Promise<Map<number, T>> {
  const uniqueIds = [...new Set(ids.filter((id): id is number => id !== null))];
  const result = new Map<number, T>();
  const batchSize = 100;
  for (let index = 0; index < uniqueIds.length; index += batchSize) {
    const chunk = uniqueIds.slice(index, index + batchSize);
    const rows = await readAllPages(async (from, to) => read(chunk, from, to), {
      batchSize, identity: row => row.id, allowShortPages: true,
    });
    for (const row of rows) result.set(row.id, row);
  }
  return result;
}

function describeAssignmentScope(
  companyId: number | null,
  branchId: number | null,
  company?: { legal_name_en: string; company_code: string },
  branch?: { branch_name_en: string; branch_code: string },
): string {
  if (companyId === null && branchId === null) return "Global System";
  if (companyId === null) return `Invalid branch scope (#${branchId}, company missing)`;
  const companyLabel = company
    ? `Company: ${company.legal_name_en} (${company.company_code})`
    : `Company #${companyId} (label unavailable)`;
  if (branchId === null) return companyLabel;
  const branchLabel = branch
    ? `Branch: ${branch.branch_name_en} (${branch.branch_code})`
    : `Branch #${branchId} (label unavailable)`;
  return `${branchLabel} Â· ${companyLabel}`;
}

export async function getRoleWithUsersAction(
  roleId: number,
  { page = 1, pageSize = 25, includeInactive = false }: { page?: number; pageSize?: number; includeInactive?: boolean } = {},
): Promise<ActionResult<{
  role: Role;
  assigned_users: AssignedUserRow[];
  totalCount: number;
}>> {
  try {
    const ctx = await getAuthContext();
    if (!hasGlobalPermission(ctx, "roles.view") || !hasPermission(ctx, "users.view")) {
      return { success: false, error: "You do not have permission to view assigned users." };
    }
    if (!Number.isSafeInteger(roleId) || roleId <= 0) return { success: false, error: "Role not found." };
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000 || !Number.isSafeInteger(pageSize) ||
      pageSize < 1 || pageSize > 100 || typeof includeInactive !== "boolean") {
      return { success: false, error: "Invalid assigned-user page." };
    }

    const supabase = await createClient();
    const { data: role, error: roleError } = await supabase
      .from("roles")
      .select("*")
      .eq("id", roleId)
      .single();

    if (roleError || !role) return { success: false, error: "Role could not be loaded." };

    // Native RLS remains authoritative. Apply the same explicit Users tuple to the count and page,
    // including while the directory and catalogue database changes are being rolled out.
    const globalUserView = hasGlobalPermission(ctx, "users.view");
    const scopeClauses = [...new Set((ctx.roleAssignments ?? []).flatMap(assignment => {
      const { ownerCompanyId, branchId } = assignment;
      if (ownerCompanyId === null || !assignment.permissionCodes.includes("users.view")) return [];
      return branchId === null ? [`owner_company_id.eq.${ownerCompanyId}`]
        : [`and(owner_company_id.eq.${ownerCompanyId},branch_id.eq.${branchId})`];
    }))];
    if (!globalUserView && scopeClauses.length === 0) return { success: true, data: { role, assigned_users: [], totalCount: 0 } };

    const assignmentQuery = supabase
      .from("user_roles")
      .select("id,user_profile_id,owner_company_id,branch_id,is_active,assigned_at,assigned_by", { count: "exact" })
      .eq("role_id", roleId)
      .order("assigned_at", { ascending: false })
      .order("id", { ascending: false });
    if (!includeInactive) assignmentQuery.eq("is_active", true);
    if (!globalUserView) assignmentQuery.or(scopeClauses.join(","));
    const first = (page - 1) * pageSize;
    const last = first + pageSize - 1;
    let firstRead = await assignmentQuery.range(first, last);
    if (first > 0 && firstRead.status === 416 && firstRead.error?.code === "PGRST103") {
      const probe = await assignmentQuery.range(0, 0);
      if (!probe.error && probe.count !== null && probe.count <= first) firstRead = { ...probe, data: [] };
    }
    const totalCount = firstRead.count;
    if (firstRead.error || !Array.isArray(firstRead.data) || totalCount === null || !Number.isSafeInteger(totalCount) || totalCount < 0) {
      throw Error("Assigned user totals could not be verified.");
    }
    const userRoles = firstRead.data;
    const expected = Math.min(pageSize, Math.max(0, totalCount - first));
    while (userRoles.length > 0 && userRoles.length < expected) {
      const next = await assignmentQuery.range(first + userRoles.length, last);
      if (next.error || next.count !== totalCount || !next.data?.length) throw Error("Assigned user page changed while loading.");
      userRoles.push(...next.data);
    }
    if (userRoles.length !== expected || new Set(userRoles.map(row => row.id)).size !== expected || userRoles.some(row =>
      (!includeInactive && !row.is_active) || (!globalUserView && (row.owner_company_id === null ||
        !hasPermissionInScope(ctx, "users.view", row.owner_company_id, row.branch_id)))
    )) throw Error("Assigned user page could not be verified.");

    const [profiles, companies, branches, assignedByProfiles] = await Promise.all([
      readRoleReferences(userRoles.map(row => row.user_profile_id), (ids, from, to) => supabase
        .from("user_profiles").select("id,user_code,full_name,display_name,status,auth_user_id", { count: "exact" })
        .in("id", ids).order("id").range(from, to)),
      readRoleReferences(userRoles.map(row => row.owner_company_id), (ids, from, to) => supabase
        .from("owner_companies").select("id,company_code,legal_name_en", { count: "exact" })
        .in("id", ids).order("id").range(from, to)),
      readRoleReferences(userRoles.map(row => row.branch_id), (ids, from, to) => supabase
        .from("branches").select("id,owner_company_id,branch_code,branch_name_en", { count: "exact" })
        .in("id", ids).order("id").range(from, to)),
      readRoleReferences(userRoles.map(row => row.assigned_by), (ids, from, to) => supabase
        .from("user_profiles").select("id,full_name,display_name", { count: "exact" })
        .in("id", ids).order("id").range(from, to)),
    ]);

    const authUserIds = [...profiles.values()].flatMap(profile => profile.auth_user_id ? [profile.auth_user_id] : []);
    const emailMap = authUserIds.length > 0
      ? await batchSafeAuthMetadata(authUserIds)
      : new Map();

    const globalAdmin = isGlobalAdmin(ctx);
    const reservedScope = administratorScope(role.role_code);
    const assigned_users: AssignedUserRow[] = userRoles.map((ur) => {
      const profile = profiles.get(ur.user_profile_id);
      const company = ur.owner_company_id === null ? undefined : companies.get(ur.owner_company_id);
      const branchMatch = ur.branch_id === null ? undefined : branches.get(ur.branch_id);
      const branch = branchMatch?.owner_company_id === ur.owner_company_id ? branchMatch : undefined;
      const assignedByProfile = ur.assigned_by === null ? undefined : assignedByProfiles.get(ur.assigned_by);

      const authMeta = profile?.auth_user_id ? emailMap.get(profile.auth_user_id) : undefined;
      const canDelegateBranchAdmin = reservedScope !== "branch" || ctx.roleAssignments?.some(assignment =>
        assignment.roleCode === "company_admin" && assignment.ownerCompanyId === ur.owner_company_id && assignment.branchId === null
      );
      const canRemove = globalAdmin || (
        reservedScope !== "global" && reservedScope !== "company" && canDelegateBranchAdmin &&
        ur.user_profile_id !== ctx.profile?.id &&
        ur.owner_company_id !== null && hasPermissionInScope(ctx, "users.roles.assign", ur.owner_company_id, ur.branch_id)
      );

      return {
        user_role_id: ur.id,
        user_profile_id: ur.user_profile_id,
        user_code: profile?.user_code ?? null,
        full_name: profile?.full_name ?? null,
        display_name: profile?.display_name ?? null,
        email: authMeta?.email ?? null,
        status: profile?.status ?? null,
        owner_company_id: ur.owner_company_id,
        branch_id: ur.branch_id,
        company_code: company?.company_code ?? null,
        company_name: company?.legal_name_en ?? null,
        branch_code: branch?.branch_code ?? null,
        branch_name: branch?.branch_name_en ?? null,
        scope_label: describeAssignmentScope(ur.owner_company_id, ur.branch_id, company, branch),
        assigned_at: ur.assigned_at,
        assigned_by_name: assignedByProfile
          ? (assignedByProfile.display_name ?? assignedByProfile.full_name ?? null)
          : null,
        is_active: ur.is_active,
        can_open_user: !!profile,
        can_remove_assignment: ur.is_active && !!profile && canRemove,
      };
    });

    const current = await getAuthContext();
    if (hrReadIdentity(current) !== hrReadIdentity(ctx)) {
      return { success: false, error: "Assigned user access changed. Reload this role and try again." };
    }
    return { success: true, data: { role, assigned_users, totalCount } };
  } catch (error) {
    logger.error("getRoleWithUsersAction exception", error);
    return { success: false, error: "Assigned users could not be loaded." };
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// PERMISSIONS FOR ROLE RECORD (USERS.3)
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type PermissionGroupRow = {
  module_code: string;
  permissions: Array<{
    id: number;
    administrator_scope: string | null;
    source_module_code: string;
    permission_code: string;
    permission_name: string;
    action_code: string;
    description: string | null;
    is_active: boolean;
    assigned: boolean;
    inherited: boolean;
  }>;
};

export async function getRolePermissionsAction(
  roleId: number,
): Promise<ActionResult<{
  groups: PermissionGroupRow[];
  is_system_role: boolean;
  role_code: string;
  can_manage: boolean;
  is_global_admin: boolean;
}>> {
  try {
    const ctx = await getAuthContext();
    if (!hasGlobalPermission(ctx, "permissions.view")) {
      return { success: false, error: "You do not have permission to view role permissions." };
    }
    if (!Number.isSafeInteger(roleId) || roleId <= 0) return { success: false, error: "Role could not be loaded." };

    const supabase = await createClient();
    const { data: role, error: roleError } = await supabase.from("roles").select("role_code,is_system_role,is_active").eq("id", roleId).single();
    if (roleError || !role) return { success: false, error: "Role could not be loaded." };
    const [allPerms, rolePerms] = await Promise.all([
      readAllPages<Pick<Permission, "id" | "permission_code" | "permission_name" | "action_code" | "description" |
        "is_active" | "module_code" | "sort_order" | "administrator_scope">>(async (from, to) => supabase
        .from("permissions")
        .select("id,permission_code,permission_name,action_code,description,is_active,module_code,sort_order,administrator_scope", { count: "exact" })
        .order("module_code").order("sort_order").order("permission_code").order("id").range(from, to),
      { batchSize: 200, identity: row => row.id, allowShortPages: true }),
      readAllPages(async (from, to) => supabase
        .from("role_permissions")
        .select("id,permission_id", { count: "exact" })
        .eq("role_id", roleId)
        .order("id").range(from, to),
      { batchSize: 200, identity: row => row.id, allowShortPages: true }),
    ]);
    const current = await getAuthContext();
    if (hrReadIdentity(current) !== hrReadIdentity(ctx)) {
      return { success: false, error: "Permission access changed. Reload this role and try again." };
    }
    const assignedIds = new Set(rolePerms.map(row => row.permission_id));

    // Group by module_code
    const groupMap = new Map<string, PermissionGroupRow["permissions"]>();
    for (const perm of allPerms) {
      const moduleGroup = permissionModuleGroup(perm.module_code);
      const scope = perm.administrator_scope;
      const inherited = role.is_system_role && role.is_active && perm.is_active === true && (
        administratorScope(role.role_code) === "global" ||
        (assignedIds.has(perm.id) && (scope === "company" || scope === "branch") && inheritsAdministratorPermission(role.role_code, scope))
      );
      if (!groupMap.has(moduleGroup)) groupMap.set(moduleGroup, []);
      groupMap.get(moduleGroup)!.push({
        id: perm.id,
        administrator_scope: scope ?? null,
        source_module_code: perm.module_code,
        permission_code: perm.permission_code,
        permission_name: perm.permission_name,
        action_code: perm.action_code,
        description: perm.description ?? null,
        is_active: perm.is_active === true,
        assigned: assignedIds.has(perm.id),
        inherited,
      });
    }

    const groups: PermissionGroupRow[] = Array.from(groupMap.entries()).map(([module_code, permissions]) => ({
      module_code,
      permissions,
    }));

    return {
      success: true,
      data: {
        groups, is_system_role: role.is_system_role, role_code: role.role_code,
        can_manage: hasGlobalPermission(ctx, "roles.manage"),
        is_global_admin: isGlobalAdmin(ctx),
      },
    };
  } catch (error) {
    logger.error("getRolePermissionsAction exception", error);
    return { success: false, error: "Role permissions could not be loaded." };
  }
}
