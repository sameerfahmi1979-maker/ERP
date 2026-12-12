"use server";
import "server-only";
import { createClient } from "@/lib/supabase/server";
import { getAuthContext, hasGlobalPermission, isGlobalAdmin, assertAccountActive } from "@/lib/rbac/check";
import { permissionEditReason } from "@/features/permissions/permission-access";
import { revalidatePath } from "next/cache";
import { z } from "zod";
export type PermissionDraftChangeInput = {
  permissionId: number;
  permissionCode: string;
  permissionName: string;
  roleId: number;
  roleCode: string;
  roleName: string;
  action: "grant" | "revoke";
  expectedAssigned?: boolean;
};

export type BatchChangeResult = {
  permissionId: number;
  roleId: number;
  action: "grant" | "revoke";
  success: boolean;
  error?: string;
};

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
};


const batchSchema = z.array(z.object({
  roleId: z.number().int().positive(), permissionId: z.number().int().positive(), action: z.enum(["grant","revoke"]),
  expectedAssigned: z.boolean().optional(),
}).refine(change => change.expectedAssigned === undefined || change.expectedAssigned === (change.action === "revoke"))).max(500);
const receipts = z.array(z.object({
  roleId: z.int().positive(), permissionId: z.int().positive(), action: z.enum(["grant", "revoke"]), success: z.literal(true),
}));

export async function saveRolePermissionDraftChanges(changes: PermissionDraftChangeInput[]): Promise<{ success: boolean; results: BatchChangeResult[]; error?: string; refreshFailed?: boolean }> {
  const parsed = batchSchema.safeParse(changes);
  if (!parsed.success) return { success: false, results: [], error: "Invalid permission change batch." };
  try {
    const ctx = await getAuthContext(); assertAccountActive(ctx);
    if (!hasGlobalPermission(ctx, "permissions.view") || !hasGlobalPermission(ctx, "roles.manage")) {
      return { success: false, results: [], error: "Changing role permissions requires permissions.view and roles.manage at Global System scope." };
    }
    if (!parsed.data.length) return { success: true, results: [] };
    if (new Set(parsed.data.map(c => c.roleId + ":" + c.permissionId)).size !== parsed.data.length) return { success: false, results: [], error: "Duplicate permission changes are not allowed." };
    // The browser's labels and system-role flags are untrusted. Recheck the IDs
    // against the current RLS-visible catalog before the transactional RPC.
    const client = await createClient();
    const [roles, permissions] = await Promise.all([
      client.from("roles").select("id, role_code, is_system_role, is_active").in("id", [...new Set(parsed.data.map(c => c.roleId))]),
      client.from("permissions").select("id, permission_code, is_active").in("id", [...new Set(parsed.data.map(c => c.permissionId))]),
    ]);
    if (roles.error || permissions.error) return { success: false, results: [], error: "Role and permission details could not be verified. Reload and review your draft." };
    const roleMap = new Map(roles.data.map(role => [role.id, role]));
    const permissionMap = new Map(permissions.data.map(p => [p.id, p]));
    const access = {
      canManage: true, isGlobalAdmin: isGlobalAdmin(ctx),
      heldRoleIds: (ctx.roleAssignments ?? []).map(assignment => assignment.roleId),
    };
    for (const [index, change] of parsed.data.entries()) {
      const role = roleMap.get(change.roleId);
      const permission = permissionMap.get(change.permissionId);
      if (!role || !permission) return { success: false, results: [], error: "A role or permission is unavailable. Reload and review your draft." };
      const reviewed = changes[index];
      if ((reviewed.roleCode && reviewed.roleCode !== role.role_code) ||
          (reviewed.permissionCode && reviewed.permissionCode !== permission.permission_code)) {
        return { success: false, results: [], error: "A role or permission changed since review. Reload and review your draft." };
      }
      const reason = permissionEditReason(role, permission, change.action === "revoke", access);
      if (reason) return { success: false, results: [], error: `Cannot change ${role.role_code}. ${reason}.` };
    }
    const { data, error } = await client.rpc("f03_apply_permission_batch", { changes: parsed.data });
    if (error) {
      const message = error.code === "P0001" ? "A grant changed since review. Reload and review your draft."
        : error.code === "42501" ? "Access was denied. Check your current role and the selected role’s restrictions."
        : "The permission changes could not be confirmed. Reload before retrying.";
      return { success: false, results: parsed.data.map(c => ({ ...c, success: false, error: message })), error: message };
    }
    const confirmed = receipts.safeParse(data);
    if (!confirmed.success || confirmed.data.length !== parsed.data.length || confirmed.data.some((receipt, index) => {
      const requested = parsed.data[index];
      return receipt.roleId !== requested.roleId || receipt.permissionId !== requested.permissionId || receipt.action !== requested.action;
    })) return { success: false, results: [], error: "The save could not be confirmed. Reload and review the current grants before retrying." };
    try {
      revalidatePath("/admin/permissions"); revalidatePath("/admin/roles");
    } catch {
      return { success: true, results: confirmed.data, refreshFailed: true };
    }
    return { success: true, results: confirmed.data };
  } catch { return { success: false, results: [], error: "No permission changes were confirmed. Please reload and review." }; }
}

export async function assignPermissionToRole(roleId: number, permissionId: number): Promise<ActionResult> {
  const result = await saveRolePermissionDraftChanges([{ roleId,permissionId,action:"grant",permissionCode:"",permissionName:"",roleCode:"",roleName:"" }]);
  return { success: result.success, error: result.error };
}
export async function removePermissionFromRole(roleId: number, permissionId: number): Promise<ActionResult> {
  const result = await saveRolePermissionDraftChanges([{ roleId,permissionId,action:"revoke",permissionCode:"",permissionName:"",roleCode:"",roleName:"" }]);
  return { success: result.success, error: result.error };
}
