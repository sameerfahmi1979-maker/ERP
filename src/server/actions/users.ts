"use server";

import "server-only";

import { createClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAuthContext, hasPermission, hasGlobalPermission, hasPermissionInScope, isGlobalAdmin, assertAccountActive } from "@/lib/rbac/check";
import { revalidatePath } from "next/cache";
import { logAudit, createAuditDiff } from "@/server/actions/audit";
import { sanitizeServerActionError } from "@/lib/audit/sanitizers";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { assignmentScopeError } from "@/lib/rbac/administrator-policy";
import { issueAccountInvitation } from "@/lib/auth/invitations";
import { sendSecurityTemplate } from "@/lib/auth/security-email";
import {
  adminUpdateUserProfileSchema,
  userRoleAssignmentSchema,
  userRoleRemovalSchema,
  createUserSchema,
  type AdminUpdateUserProfileInput,
  type UserRoleAssignmentInput,
  type UserRoleRemovalInput,
  type CreateUserInput,
} from "@/features/users/user-schema";

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
  warning?: string;
  pendingReview?: string;
};

// A one-time permit is bound to the authenticated account by the database.
// No role, user or branch identifiers are accepted from the browser.
export async function branchPayrollPermit(confirmAssignment: boolean): Promise<ActionResult<boolean>> {
  const ctx = await getAuthContext();
  assertAccountActive(ctx);
  if (!ctx.profile || !isGlobalAdmin(ctx) || !hasGlobalPermission(ctx, "users.roles.assign")) return { success: false };
  const db = await createClient();
  const { data, error } = await db.rpc("my_branch_payroll_permit");
  const permit = data?.[0];
  if (error || !permit || permit.profile_id !== ctx.profile.id) return { success: false };
  if (confirmAssignment !== true) return { success: true, data: true };
  const result = await db.rpc("erp_assign_user_role", {
    target_profile_id: ctx.profile.id, target_role_id: permit.role_id,
    company_id: permit.company_id, branch_id: permit.branch_id, assignment_active: true,
  });
  if (result.error || !result.data) return { success: false };
  revalidatePath("/admin/users");
  return { success: true, data: true };
}

// ── USERS.1 — Last system-admin protection ────────────────────────────────────

/**
 * Blocks deactivation / deletion of the last active system_admin.
 * Throws a typed ActionResult-compatible error string if the guard triggers.
 */
async function assertNotLastSystemAdmin(userProfileId: number, actorCtx?: import("@/lib/rbac/check").AuthContext, attemptedAction?: string): Promise<string | null> {
  // Internal preflight after actor authorization. The database trigger is the concurrent guard.
  const supabase = createAdminClient();

  // Only active, global assignments confer administrator authority.
  const { data: targetRoles, error: targetError } = await supabase
    .from("user_roles")
    .select("role_id, roles!inner(role_code, is_active)")
    .eq("user_profile_id", userProfileId)
    .eq("is_active", true).is("owner_company_id", null).is("branch_id", null);

  if (targetError) return "Cannot verify administrator safety. No change was made.";
  const isSystemAdmin = (targetRoles ?? []).some((row) => {
    const r = row.roles as { role_code?: string; is_active?: boolean } | null;
    return r?.role_code === "system_admin" && r.is_active === true;
  });

  if (!isSystemAdmin) return null; // Not a system admin — no restriction

  // Count total active system_admin users (active role + active profile)
  const { data: adminAssignments, error: adminError } = await supabase
    .from("user_roles")
    .select("user_profile_id, roles!inner(role_code, is_active), user_profiles!inner(status)")
    .eq("is_active", true).is("owner_company_id", null).is("branch_id", null);

  if (adminError) return "Cannot verify administrator safety. No change was made.";
  const activeAdminCount = new Set((adminAssignments ?? []).filter((row) => {
    const role = row.roles as { role_code?: string; is_active?: boolean } | null;
    const profile = row.user_profiles as { status?: string } | null;
    return role?.role_code === "system_admin" && role.is_active === true && profile?.status === "active";
  }).map(row => row.user_profile_id)).size;

  if (activeAdminCount <= 1) {
    // Log LAST_ADMIN_GUARD_TRIGGERED
    if (actorCtx?.profile) {
      await logAudit({
        module_code: "users",
        entity_name: "user_profiles",
        entity_id: userProfileId,
        entity_reference: `user-${userProfileId}`,
        action: "LAST_ADMIN_GUARD_TRIGGERED",
        new_values: {
          target_user_profile_id: userProfileId,
          target_role_code: "system_admin",
          attempted_action: attemptedAction ?? "unknown",
          reason: "last_active_system_admin",
          active_system_admin_count: activeAdminCount,
        },
      }).catch(() => {});
    }
    return "Cannot deactivate or delete the last active system administrator.";
  }
  return null;
}

/**
 * Create new user (Admin only)
 * Creates Auth user and user profile with optional initial role assignment
 * Uses service-role Supabase Admin API (server-only)
 * Phase 002D
 */
export async function createUser(input: CreateUserInput): Promise<ActionResult<{ user_profile_id: number; stages: Record<string, string> }>> {
  let createdProfileId: number | null = null;
  let createdAuthId: string | null = null;
  let operationId: string | null = null;
  let journalStarted = false;
  const stages: Record<string, string> = { identity: "not_started", profile: "not_started", role: "not_requested", email: "not_requested", audit: "not_started" };
  const receipt = async (state: string): Promise<boolean> => {
    if (!journalStarted || !operationId) return false;
    try {
      const r = await createAdminClient().from("erp_account_provisioning_operations").update({ state, auth_user_id: createdAuthId, profile_id: createdProfileId, stages, updated_at: new Date().toISOString() }).eq("id",operationId).select("id");
      return !r.error && r.data?.length === 1;
    } catch { return false; }
  };
  try {
    const validated = createUserSchema.parse(input);
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    const scopeAllows = (permission: string, company: number | null | undefined, branch: number | null | undefined) =>
      company == null ? hasGlobalPermission(ctx, permission) : hasPermissionInScope(ctx, permission, company, branch ?? null);
    if (!scopeAllows("users.create", validated.owner_company_id, validated.branch_id)) return { success: false, error: "You cannot create an account in this scope." };
    if (validated.branch_id && !validated.owner_company_id) return { success: false, error: "A branch requires its company." };
    if (validated.initial_role_id && !scopeAllows("users.roles.assign", validated.initial_role_scope_company_id, validated.initial_role_scope_branch_id)) {
      return { success: false, error: "Initial role assignment requires users.roles.assign in that scope." };
    }
    const admin = createAdminClient();
    if (validated.initial_role_id) {
      const selected = await admin.from('roles').select('role_code,is_active,is_assignable').eq('id', validated.initial_role_id).maybeSingle();
      if (selected.error || !selected.data?.is_active || selected.data.is_assignable === false) return { success: false, error: 'The initial role is unavailable.' };
      const shapeError = assignmentScopeError(selected.data.role_code, validated.initial_role_scope_company_id ?? null, validated.initial_role_scope_branch_id ?? null);
      if (shapeError) return { success: false, error: shapeError };
    }
    if (validated.owner_company_id != null) {
      const company = await admin.from("owner_companies").select("id").eq("id", validated.owner_company_id).eq("status", "active").maybeSingle();
      if (company.error || company.data?.id !== validated.owner_company_id) return { success: false, error: "The selected company is unavailable." };
    }
    if (validated.branch_id != null) {
      const branch = await admin.from("branches").select("owner_company_id").eq("id", validated.branch_id).eq("status", "active").maybeSingle();
      if (branch.error || branch.data?.owner_company_id !== validated.owner_company_id) return { success: false, error: "Choose an active branch belonging to the selected company." };
    }
    operationId = validated.creation_operation_id ?? randomUUID();
    const emailHash = createHash("sha256").update(validated.email).digest("hex");
    // Bind retries to the requested profile and grant. Never persist a password or
    // password digest. An acknowledged retry cannot update the original password.
    const { temporary_password: omittedPassword, ...receiptInput } = validated;
    void omittedPassword;
    const requestHash = createHash("sha256").update(JSON.stringify(receiptInput)).digest("hex");
    const journal = await admin.from("erp_account_provisioning_operations").insert({
      id: operationId, actor_profile_id: ctx.profile!.id, target_email_hash: emailHash, request_hash: requestHash, stages,
    });
    if (journal.error) {
      // A repeated request may acknowledge its completed account, never create it twice.
      const prior = await admin.from("erp_account_provisioning_operations").select("state,profile_id,stages")
        .eq("id", operationId).eq("actor_profile_id", ctx.profile!.id).eq("target_email_hash", emailHash).eq("request_hash", requestHash).maybeSingle();
      if (!prior.error && prior.data?.profile_id && ["completed", "partial"].includes(prior.data.state)) {
        const db = await createClient();
        const current = await db.rpc("administrator_can_manage_identity", { target_profile: prior.data.profile_id, capability: "users.view" });
        if (!current.error && current.data === true) {
          return { success: true, data: {user_profile_id:prior.data.profile_id,stages:prior.data.stages}, error: "This account already exists from this request. No additional changes were made." };
        }
      }
      return { success: false, error: `Creation is pending or could not be journaled. Review operation ${operationId}; do not repeat account creation.` };
    }
    journalStarted = true;
    // Create first, rather than generateLink(invite) which can address an existing identity.
    // This guarantees compensation never deletes someone else's pre-existing account.
    const temporaryPassword = validated.send_invite_email ? randomBytes(24).toString("base64url") + "aA9!" : validated.temporary_password;
    if (!temporaryPassword) { await receipt("failed"); return { success: false, error: "A temporary password is required." }; }
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email: validated.email, password: temporaryPassword, email_confirm: !validated.send_invite_email,
      user_metadata: { full_name: validated.full_name },
    });
    if (createError || !created.user) { await receipt("needs_reconciliation"); return { success: false, error: `Identity creation was not confirmed. Review operation ${operationId} and any existing account before retrying.` }; }
    const authUser = created.user;
    createdAuthId = authUser.id;
    stages.identity = "created";
    if (!await receipt("identity_created")) throw new Error("Identity receipt not persisted");
    const now = new Date().toISOString();
    const { data: profile, error: profileError } = await admin.from("user_profiles").upsert({
      auth_user_id: authUser.id, full_name: validated.full_name, display_name: validated.display_name,
      phone: validated.phone, job_title: validated.job_title, department: validated.department,
      owner_company_id: validated.owner_company_id, branch_id: validated.branch_id, status: validated.status,
      must_change_password: true, last_password_security_action: "account_created", last_password_security_action_at: now,
      ...(!validated.send_invite_email ? { password_set_by_admin_at: now, email_confirmed_by_admin_at: now, email_confirmed_by_admin_id: ctx.profile!.id } : {}),
    }, { onConflict: "auth_user_id" }).select("id").single();
    if (profileError || !profile) {
      const { error: cleanupError } = await admin.auth.admin.deleteUser(authUser.id);
      await receipt(cleanupError ? "needs_reconciliation" : "compensated");
      return { success: false, error: cleanupError
        ? `Profile setup and identity cleanup failed. Administrator reconciliation is required for Auth identity ${authUser.id}; do not retry creation.`
        : "Profile setup failed. The newly created identity was removed; no invitation was sent." };
    }
    createdProfileId = profile.id;
    stages.profile = "created";
    if (!await receipt("profile_created")) throw new Error("Profile receipt not persisted");
    const warnings: string[] = [];
    if (validated.initial_role_id) {
      const assigned = await assignRoleToUser({ user_profile_id: profile.id, role_id: validated.initial_role_id,
        owner_company_id: validated.initial_role_scope_company_id, branch_id: validated.initial_role_scope_branch_id, is_active: true });
      stages.role = assigned.pendingReview ? "pending_review" : assigned.success ? "assigned" : "failed";
      if (assigned.pendingReview) warnings.push("The initial role awaits independent approval. It has not been granted.");
      else if (!assigned.success) warnings.push("Initial role was not assigned. Review the account and assign only the permitted scope.");
    }
    if (validated.send_invite_email) {
      const site = process.env.NEXT_PUBLIC_SITE_URL ?? "https://erp.algt.net";
      const link = await issueAccountInvitation({ profileId: profile.id, authUserId: authUser.id, email: validated.email, siteUrl: site }).catch(() => null);
      if (!link) {
        stages.email = "link_failed"; warnings.push("Account created, but setup-link generation failed. Use resend from this account.");
      } else {
        const delivery = await sendSecurityTemplate({ to: validated.email, profileId: profile.id, kind: "invite", variables: {
          display_name: validated.full_name, action_link: link.actionLink, invitation_expires_at: link.expiresAt,
          login_url: new URL("/login",site).href, company_name: process.env.NEXT_PUBLIC_ERP_COMPANY_NAME ?? "ALGT ERP",
          support_email: process.env.NEXT_PUBLIC_ERP_SUPPORT_EMAIL ?? "support@algt.net",
          expiry_note: "This is a one-time link. Request a new invitation if it expires.",
        } });
        stages.email = delivery.accepted ? "provider_accepted" : "not_confirmed";
        if (!delivery.accepted || !delivery.recorded) warnings.push("Setup-email delivery or its receipt needs review. Do not recreate the account.");
      }
    }
    const audit = await logAudit({ module_code: "users", entity_name: "user_profiles", entity_id: profile.id, entity_reference: String(profile.id),
      action: "USER_CREATED", new_values: { stages, must_change_password: true }, owner_company_id: validated.owner_company_id, branch_id: validated.branch_id });
    stages.audit = audit.success ? "recorded" : "failed";
    if (!audit.success) warnings.push("Account exists, but the audit receipt needs review.");
    if (!await receipt(warnings.length ? "partial" : "completed")) warnings.push(`Provisioning receipt needs reconciliation: ${operationId}.`);
    revalidatePath("/admin/users");
    return { success: true, data: { user_profile_id: profile.id, stages }, ...(warnings.length ? { error: warnings.join(" ") } : {}) };
  } catch {
    if (journalStarted) await receipt(createdProfileId ? "partial" : "needs_reconciliation");
    if (createdProfileId) return { success: true, data: { user_profile_id: createdProfileId, stages }, error: "The account was created, but a follow-up step failed. Review this account; do not create it again." };
    if (journalStarted) return { success: false, error: `Creation was interrupted and needs reconciliation (operation ${operationId}${createdAuthId ? `, identity ${createdAuthId}` : ""}). Do not recreate this account until its state is verified.` };
    return { success: false, error: "User creation failed validation or could not start." };
  }
}

/**
 * Admin update user profile
 * Server action with RLS and audit logging
 */
export async function adminUpdateUserProfile(
  input: AdminUpdateUserProfileInput,
): Promise<ActionResult<{ changed: boolean }>> {
  try {
    // 1. Validate input
    const validated = adminUpdateUserProfileSchema.parse(input);
    const { id, expected_updated_at, ...updates } = validated;

    // 2. Check permissions
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    if (!hasPermission(ctx, "users.update")) {
      await logAudit({
        module_code: "users", entity_name: "user_profiles", entity_id: id,
        entity_reference: `user-${id}`, action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "adminUpdateUserProfile", required_permission: "users.update", target_entity_id: id },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    // Verify every active assignment on the target before reading editable values.
    const supabase = await createClient();
    const unavailable = { success: false, error: "This account is unavailable or outside your administrative scope." };
    const authority = await supabase.rpc("administrator_can_manage_identity", {
      target_profile: id, capability: "users.update",
    });
    if (authority.error || authority.data !== true) return unavailable;

    // Authenticated sessions cannot select password or confirmation metadata.
    const { data: oldData, error: readError } = await supabase
      .from("user_profiles")
      .select("id,user_code,updated_at,last_admin_updated_at,status,full_name,display_name,phone,job_title,department,owner_company_id,branch_id,notes,employee_reference")
      .eq("id", id)
      .single();

    if (readError || oldData?.id !== id) return unavailable;
    const canUpdateScope = (company: number | null, branch: number | null) =>
      company === null
        ? branch === null && hasGlobalPermission(ctx, "users.update")
        : hasPermissionInScope(ctx, "users.update", company, branch);
    if (!canUpdateScope(oldData.owner_company_id, oldData.branch_id)) return unavailable;

    // An empty optional field and a legacy blank string both represent a cleared value.
    const changes = Object.fromEntries(
      Object.entries(updates).flatMap(([field, value]) => {
        if (value === undefined) return [];
        const next = value === "" ? null : value;
        const saved = oldData[field as keyof typeof updates];
        return next === (saved === "" ? null : saved ?? null) ? [] : [[field, next]];
      }),
    );
    if (Object.keys(changes).length === 0) return { success: true, data: { changed: false } };

    const staleMessage = "This profile changed since it was opened. Reload it before saving your edits.";
    if (expected_updated_at !== undefined && expected_updated_at !== oldData.updated_at) {
      return { success: false, error: staleMessage };
    }

    // USERS.1 — Last-admin guard: block deactivation of sole system_admin
    if (changes.status && changes.status !== "active" && oldData.status === "active") {
      const adminGuard = await assertNotLastSystemAdmin(id, ctx, "deactivate_user");
      if (adminGuard) return { success: false, error: adminGuard };
    }

    // Missing fields preserve their previous values. Explicit null can widen a branch
    // to its entire company and must never be treated as an ordinary profile edit.
    if ("owner_company_id" in changes || "branch_id" in changes) {
      const company = updates.owner_company_id === undefined ? oldData.owner_company_id : updates.owner_company_id;
      const branch = updates.branch_id === undefined ? oldData.branch_id : updates.branch_id;
      if (id === ctx.profile?.id || !canUpdateScope(company, branch)) {
        return { success: false, error: "This account cannot be moved to the requested scope." };
      }
      if (Object.keys(changes).some(key => key !== "owner_company_id" && key !== "branch_id")) {
        return { success: false, error: "Save ordinary profile edits separately before requesting a scope change." };
      }
      if (!expected_updated_at) return { success: false, error: staleMessage };
      return requestAccessReview(supabase, id, null, company, branch, expected_updated_at);
    }

    const updatePayload = {
      ...changes,
      last_admin_updated_at: new Date().toISOString(),
    };

    const { data: updated, error } = await supabase
      .from("user_profiles")
      .update(updatePayload)
      .eq("id", id)
      .eq("updated_at", oldData.updated_at)
      .select("id")
      .maybeSingle();

    if (error) {
      logger.error("adminUpdateUserProfile error", error);
      if (error.code === "42501") return unavailable;
      return { success: false, error: "The profile update could not be confirmed. Reload this user before retrying." };
    }
    if (updated?.id !== id) return { success: false, error: staleMessage };

    // 5. Log audit
    const { old_values, new_values } = createAuditDiff(oldData, { ...oldData, ...updatePayload });
    
    const audit = await logAudit({
      module_code: "users",
      entity_name: "user_profiles",
      entity_id: id,
      entity_reference: oldData.user_code || `user-${id}`,
      action: changes.status ? "USER_STATUS_CHANGED" : "USER_UPDATED",
      old_values,
      new_values,
      owner_company_id: oldData.owner_company_id ?? undefined,
      branch_id: oldData.branch_id ?? undefined,
    }).catch(() => ({ success: false }));

    const warnings: string[] = [];
    if (!audit.success) warnings.push("The profile saved. The audit entry needs review.");
    try {
      revalidatePath("/admin/users");
    } catch (refreshError) {
      logger.error("adminUpdateUserProfile refresh error", refreshError);
      warnings.push("The profile saved. Refresh the Users list to see the changes.");
    }

    return {
      success: true,
      data: { changed: true },
      ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
    };
  } catch (error) {
    logger.error("adminUpdateUserProfile exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

/**
 * Assign a role and record the exact assignment in one database transaction.
 */
export async function assignRoleToUser(
  input: UserRoleAssignmentInput,
): Promise<ActionResult<{ id: number }>> {
  try {
    const validated = userRoleAssignmentSchema.parse(input);
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    if (ctx.profile?.id === validated.user_profile_id) {
      return { success: false, error: "You cannot grant a role to yourself." };
    }
    if (validated.branch_id != null && validated.owner_company_id == null) {
      return { success: false, error: "A branch requires its company." };
    }
    if (!hasPermission(ctx, "users.roles.assign")) {
      await logAudit({
        module_code: "users", entity_name: "user_roles", entity_id: 0,
        entity_reference: "role-assign", action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "assignRoleToUser", required_permission: "users.roles.assign" },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();
    const { data: id, error } = await supabase.rpc("erp_assign_user_role", {
      target_profile_id: validated.user_profile_id,
      target_role_id: validated.role_id,
      company_id: validated.owner_company_id ?? null,
      branch_id: validated.branch_id ?? null,
      assignment_active: validated.is_active,
    });
    if (error) {
      if (error.code === "PT428" && validated.is_active) {
        return requestAccessReview(supabase, validated.user_profile_id, validated.role_id,
          validated.owner_company_id ?? null, validated.branch_id ?? null, null);
      }
      logger.error("assignRoleToUser error", error);
      if (error.code === "23505" && error.message.includes("user_roles_scope_unique")) {
        return { success: false, error: "This role assignment already exists for this user with the same scope." };
      }
      if (error.code === "42501") {
        return { success: false, error: "You cannot grant this role to the selected user in the requested scope." };
      }
      if (error.code === "23514") {
        return { success: false, error: "The role is unavailable for this assignment." };
      }
    }
    if (error || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      return { success: false, error: "The role assignment could not be confirmed. Reload this user before retrying." };
    }

    const warning = refreshUserListAfterRoleChange();
    return { success: true, data: { id }, ...(warning ? { warning } : {}) };
  } catch (error) {
    logger.error("assignRoleToUser exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

/**
 * Remove only the selected role assignment and record its exact scope.
 */
export async function removeRoleFromUser(
  input: UserRoleRemovalInput,
): Promise<ActionResult> {
  try {
    const validated = userRoleRemovalSchema.parse(input);
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    if (!hasPermission(ctx, "users.roles.assign")) {
      await logAudit({
        module_code: "users", entity_name: "user_roles", entity_id: 0,
        entity_reference: "role-remove", action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "removeRoleFromUser", required_permission: "users.roles.assign" },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    const supabase = await createClient();
    const { data: removedId, error } = await supabase.rpc("erp_remove_user_role", {
      assignment_id: validated.user_role_id,
    });
    if (error) {
      logger.error("removeRoleFromUser error", error);
      if (error.code === "42501" && error.message.includes("last active system administrator")) {
        await logAudit({
          module_code: "users", entity_name: "user_roles", entity_id: validated.user_role_id,
          entity_reference: "role-remove", action: "LAST_ADMIN_GUARD_TRIGGERED",
          new_values: { attempted_action: "remove_role", reason: "last_active_system_admin" },
        }).catch(() => {});
        return { success: false, error: "The last active system administrator must retain this role." };
      }
      if (error.code === "42501") {
        return { success: false, error: "This role assignment is unavailable. Reload this user to check their current roles." };
      }
    }
    if (error || removedId !== validated.user_role_id) {
      return { success: false, error: "Role removal could not be confirmed. Reload this user before retrying." };
    }

    const warning = refreshUserListAfterRoleChange();
    return { success: true, ...(warning ? { warning } : {}) };
  } catch (error) {
    logger.error("removeRoleFromUser exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

async function requestAccessReview(
  db: Awaited<ReturnType<typeof createClient>>, target: number, role: number | null,
  company: number | null, branch: number | null, version: string | null,
): Promise<{ success: false; pendingReview?: string; error: string }> {
  try {
    const result = await db.rpc("erp_request_admin_access", {
      p_target: target, p_role: role, p_company: company, p_branch: branch, p_version: version,
    });
    if (!result.error && typeof result.data === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(result.data)) {
      return { success: false, pendingReview: result.data, error: "Awaiting independent approval. No access has changed." };
    }
  } catch { /* The request may already exist. Never retry with a direct write. */ }
  return { success: false, error: "The access request could not be confirmed. Reload the account before retrying." };
}

export async function decideAdminAccess(id: string, approve: boolean, reason: string): Promise<ActionResult> {
  try {
    if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
      typeof approve !== "boolean" || typeof reason !== "string" || !reason.trim() || reason.length > 1000) {
      return { success: false, error: "Choose a request and provide a decision reason." };
    }
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    if (!hasPermission(ctx, "users.view") || !(hasPermission(ctx, "users.roles.assign") || hasPermission(ctx, "users.update"))) {
      return { success: false, error: "This request is unavailable." };
    }
    const db = await createClient();
    const result = await db.rpc("erp_decide_admin_access", { p_id: id, p_approve: approve, p_reason: reason.trim() });
    if (!result.error && approve && result.data === "awaiting") {
      refreshUserListAfterRoleChange();
      return { success: true, warning: "Vote recorded. Further independent decisions are required before access changes." };
    }
    if (!result.error && result.data === (approve ? "approved" : "rejected")) {
      return { success: true, warning: refreshUserListAfterRoleChange() };
    }
  } catch { /* Only a native decision receipt is success. */ }
  return { success: false, error: "Decision unconfirmed. Refresh the pending requests and check current access." };
}

function refreshUserListAfterRoleChange(): string | undefined {
  try {
    revalidatePath("/admin/users");
  } catch (error) {
    logger.error("User role change refresh error", error);
    return "The role change saved. Refresh the Users list to see the changes.";
  }
}

/**
 * Delete user (Admin only — irreversible)
 * Deletes the Supabase Auth user (cascades to user_profiles via FK trigger).
 * Cannot delete your own account.
 */
export async function deleteUser(
  userProfileId: number,
): Promise<ActionResult> {
  const unavailable = { success: false, error: "This account is unavailable or outside your company/branch scope." };
  try {
    if (!Number.isSafeInteger(userProfileId) || userProfileId < 1) return unavailable;
    // 1. Check permissions
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    if (!hasPermission(ctx, "users.delete")) {
      await logAudit({
        module_code: "users", entity_name: "user_profiles", entity_id: userProfileId,
        entity_reference: `user-${userProfileId}`, action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "deleteUser", required_permission: "users.delete", target_entity_id: userProfileId },
      }).catch(() => {});
      return { success: false, error: "You do not have permission to perform this action." };
    }

    if (ctx.profile?.id === userProfileId) {
      return { success: false, error: "You cannot delete your own account" };
    }

    const identityClient = await createClient();
    const authority = await identityClient.rpc("administrator_can_manage_identity", {
      target_profile: userProfileId, capability: "users.delete",
    });
    if (authority.error || authority.data !== true) return unavailable;

    // 2. Fetch the profile only after verifying the target's complete authority.
    const adminClient = createAdminClient();
    const { data: profile, error: fetchError } = await adminClient
      .from("user_profiles")
      .select("id, user_code, auth_user_id, full_name, display_name, owner_company_id, branch_id")
      .eq("id", userProfileId)
      .single();

    if (fetchError || !profile) return unavailable;
    if (!(profile.owner_company_id == null ? hasGlobalPermission(ctx, "users.delete") : hasPermissionInScope(ctx, "users.delete", profile.owner_company_id, profile.branch_id))) return unavailable;
    if (!isGlobalAdmin(ctx)) {
      const targetRoles = await adminClient.from("user_roles").select("roles!inner(role_code, is_active)")
        .eq("user_profile_id", userProfileId).eq("is_active", true).is("owner_company_id", null).is("branch_id", null);
      if (targetRoles.error) return unavailable;
      if (targetRoles.data.some(row => {
        const role = (Array.isArray(row.roles) ? row.roles[0] : row.roles) as { role_code: string; is_active: boolean } | null;
        return role?.is_active && ["system_admin", "group_admin"].includes(role.role_code);
      })) return unavailable;
    }

    // USERS.1 — Last-admin guard
    const adminGuard = await assertNotLastSystemAdmin(userProfileId, ctx, "delete_user");
    if (adminGuard) return { success: false, error: adminGuard };

    // 4. Log audit before deletion (so we have a record)
    await logAudit({
      module_code: "users",
      entity_name: "user_profiles",
      entity_id: userProfileId,
      entity_reference: profile.user_code || `user-${userProfileId}`,
      action: "USER_DELETED",
      old_values: {
        user_code: profile.user_code,
        full_name: profile.full_name,
        display_name: profile.display_name,
        auth_user_id: profile.auth_user_id,
      },
      new_values: null,
      owner_company_id: profile.owner_company_id ?? undefined,
      branch_id: profile.branch_id ?? undefined,
    });

    // 5. Delete the Auth user — cascades to user_profiles via FK

    if (profile.auth_user_id) {
      const { error: deleteAuthError } = await adminClient.auth.admin.deleteUser(
        profile.auth_user_id,
      );
      if (deleteAuthError) {
        logger.error("deleteUser auth error", deleteAuthError);
        return { success: false, error: "Account deletion could not be confirmed." };
      }
    } else {
      // No auth user linked — delete the profile row directly
      const { error: deleteProfileError } = await adminClient
        .from("user_profiles")
        .delete()
        .eq("id", userProfileId);
      if (deleteProfileError) {
        logger.error("deleteUser profile error", deleteProfileError);
        return { success: false, error: "Account deletion could not be confirmed." };
      }
    }

    // 6. Revalidate
    revalidatePath("/admin/users");

    return { success: true };
  } catch (error) {
    logger.error("deleteUser exception", error);
    return unavailable;
  }
}
