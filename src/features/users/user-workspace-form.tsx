"use client";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import type { ColumnDef } from "@tanstack/react-table";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import type { UserRoleAssignment } from "@/types/domain";
import type { UserDirectoryRecord, UserRoleOption } from "@/server/queries/users";
import { scopeOptionsForOperation, type UserCompanyOption, type UserBranchOption } from "@/lib/users/scope-options";
import { branchPayrollPermit, createUser, adminUpdateUserProfile, removeRoleFromUser } from "@/server/actions/users";
import { RequiredLabel } from "@/components/erp/required-label";
import { useWorkspaceFormDirty as useFormDirty } from "@/hooks/use-workspace-form-dirty";
import { Key, User, Building2, Shield, ShieldAlert, Info, Lock, Clock, LayoutDashboard } from "lucide-react";
import type { AuthContext } from "@/lib/rbac/check";
import { useWorkspaceFormNavigation as useWorkspace } from "@/hooks/use-workspace-form-navigation";
import { useWorkspaceFormSection } from "@/hooks/use-workspace-form-section";
import { useWorkspaceFormDraft } from "@/hooks/use-workspace-form-draft";
import {
  ERPRecordWorkspaceForm,
  ERPRecordSectionPanel,
} from "@/components/workspace/erp-record-workspace-form";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AssignmentAccessPreview, useAssignmentPreview } from "./assignment-access-preview";
import { AssignRoleDialog } from "./assign-role-dialog";
import { SecuritySection } from "./user-security-section";
import { UserSecurityHistorySection } from "./user-security-history-section";
import { UserEffectiveAccessSection } from "./user-effective-access-section";
import { EmployeeIdentityLink } from "./employee-identity-link";
import { directoryActions } from "./directory-actions";
import { isGlobalAdmin, hasPermission, hasGlobalPermission, hasPermissionInScope } from "@/lib/rbac/scope";
import { administratorRoleLabel, administratorScope, administratorAccessSummary, assignmentScopeError } from "@/lib/rbac/administrator-policy";
import { assignedLocation, assignmentLocation, sameRemovalTarget } from "./assignment-summary";
import { format } from "date-fns";
import { cn } from "@/lib/utils";

type UserWorkspaceFormProps = {
  user?: UserDirectoryRecord | null;
  mode: "add" | "edit" | "view";
  authContext: AuthContext;
  companies?: UserCompanyOption[];
  branches?: UserBranchOption[];
  roles?: UserRoleOption[];
};

const FORM_ID = "user-workspace-form";
const EMPTY = "-";

function filterAssignableRoles(roles: UserRoleOption[]): UserRoleOption[] {
  return roles.filter((r) => r.is_active && r.is_assignable !== false);
}

function StatusChip({ status }: { status: string | null | undefined }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
        status === "active" && "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400",
        status === "inactive" && "bg-slate-100 text-slate-700 dark:bg-slate-900 dark:text-slate-400",
        status === "suspended" && "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-400",
        !status && "bg-muted text-muted-foreground",
      )}
    >
      {status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown"}
    </span>
  );
}

export function UserWorkspaceForm({
  user,
  mode,
  authContext,
  companies = [],
  branches = [],
  roles = [],
}: UserWorkspaceFormProps) {
  const router = useRouter();
  const { closeTab, activeTab, markDirty, forceCloseActiveTab } = useWorkspace();

  const [isSubmitting, setIsSubmitting] = useState(false);
  const creationOperation = useRef<string | null>(null);
  const actions = user ? directoryActions(authContext, user) : null;
  const canAssignRoles = mode === "edit" && actions?.assign === true;
  const canRemoveRole = (role: UserRoleAssignment) => canAssignRoles && (role.owner_company_id === null
    ? role.branch_id === null && hasGlobalPermission(authContext, "users.roles.assign")
    : hasPermissionInScope(authContext, "users.roles.assign", role.owner_company_id, role.branch_id));
  const sections = mode === "add"
    ? [
        { id: "auth", label: "Authentication", icon: Key },
        { id: "profile", label: "Profile Details", icon: User },
        { id: "assignment", label: "Organization", icon: Building2 },
        { id: "role", label: "Initial Role", icon: Shield },
      ]
    : [
        { id: "overview", label: "Overview", icon: LayoutDashboard },
        { id: "profile", label: "Profile Details", icon: User },
        { id: "assignment", label: "Organization", icon: Building2 },
        { id: "roles", label: "Roles", icon: Shield },
        { id: "security", label: "Security", icon: Lock },
        { id: "access", label: "Effective Access", icon: Shield },
        { id: "history", label: "Security History", icon: Clock },
        { id: "audit", label: "Audit Info", icon: Info },
      ];
  const [activeSection, setActiveSection] = useWorkspaceFormSection(FORM_ID, mode === "add" ? "auth" : "overview", sections.map(section => section.id));
  const [assignRoleOpen, setAssignRoleOpen] = useState(false);
  const [roleToRemove, setRoleToRemove] = useState<UserRoleAssignment | null>(null);
  const [isRemovingRole, setIsRemovingRole] = useState(false);
  const [confirmedRoleChange, setConfirmedRoleChange] = useState(false);
  const [profileCancelOpen, setProfileCancelOpen] = useState(false);

  const isEditing = mode === "edit";
  const isViewing = mode === "view";
  const [permitReady, setPermitReady] = useState(false);
  const inspectPermit = isViewing && activeSection === "roles" && !!user &&
    user.id === authContext.profile?.id && isGlobalAdmin(authContext);
  useEffect(() => {
    let current = true;
    if (inspectPermit) void branchPayrollPermit(false).then(result => {
      if (current) setPermitReady(result.success);
    }).catch(() => { if (current) setPermitReady(false); });
    return () => { current = false; };
  }, [inspectPermit]);
  const profileReadOnly = isViewing || (isEditing && !actions?.update);
  const grantOptions = scopeOptionsForOperation(authContext, companies, branches, "users.roles.assign");
  const profileOptions = scopeOptionsForOperation(authContext, companies, branches,
    profileReadOnly ? "users.view" : isEditing ? "users.update" : "users.create");

  const { isDirty, resetDirty } = useFormDirty({ formId: FORM_ID, enabled: !profileReadOnly });

  useEffect(() => {
    if (activeTab?.id) markDirty(activeTab.id, isDirty);
  }, [isDirty, activeTab?.id, markDirty]);

  const { getDraftDefault, syncDraft, writeDraftField, clearDraft } = useWorkspaceFormDraft({
    formId: FORM_ID,
    enabled: !profileReadOnly,
  });
  const [sendInvite, setSendInvite] = useState(() => getDraftDefault("send_invite_email", "true") === "true");
  const [selectedCompanyId, setSelectedCompanyId] = useState<number | null>(() => {
    const saved = getDraftDefault("owner_company_id", user?.owner_company_id ?? "");
    return saved && Number.isSafeInteger(Number(saved)) && Number(saved) > 0 ? Number(saved) : null;
  });
  const [initialRoleId, setInitialRoleId] = useState(() => getDraftDefault("initial_role_id", ""));
  const initialRole = roles.find(role => String(role.id) === initialRoleId);
  const requiredInitialScope = administratorScope(initialRole?.role_code ?? '');
  const [initialRoleScope, setInitialRoleScope] = useState(() => getDraftDefault("initial_role_scope_company_id", ""));
  // A branch that disappeared since the draft was saved must never become company-wide access.
  const [initialRoleBranch, setInitialRoleBranch] = useState(() => getDraftDefault("initial_role_scope_branch_id", ""));
  const unavailableBranch = !!initialRoleBranch && !grantOptions.branches.some(branch =>
    String(branch.id) === initialRoleBranch && String(branch.owner_company_id) === initialRoleScope);

  const roleCompanyId = initialRoleScope === "global" ? null : Number(initialRoleScope);
  const roleBranchId = initialRoleBranch ? Number(initialRoleBranch) : null;
  const initialAccess = useAssignmentPreview(mode === "add" && initialRole?.is_active && initialRole.is_assignable !== false &&
    initialRoleScope && !unavailableBranch && (roleCompanyId === null ? isGlobalAdmin(authContext) :
      grantOptions.companies.some(company => company.id === roleCompanyId)) &&
    !assignmentScopeError(initialRole.role_code, roleCompanyId, roleBranchId)
    ? { kind: "assign", user_profile_id: null, role_id: initialRole.id, owner_company_id: roleCompanyId, branch_ids: [roleBranchId] }
    : null);
  const permitAccess = useAssignmentPreview(inspectPermit && permitReady ? { kind: "permit", user_profile_id: user.id } : null);

  const filteredBranches = selectedCompanyId
    ? profileOptions.branches.filter((b) => b.owner_company_id === selectedCompanyId)
    : [];


  const handleRequestClose = () => closeTab(activeTab?.id ?? "");
  const handleProfileCancel = () => {
    if (isEditing && isDirty && confirmedRoleChange) setProfileCancelOpen(true);
    else handleRequestClose();
  };

  const refreshProfileDisplay = (message: string) => {
    try {
      router.refresh();
    } catch {
      toast.warning(message);
    }
  };

  const handleSave = async (): Promise<boolean> => {
    if (profileReadOnly) return false;
    const form = document.getElementById(FORM_ID) as HTMLFormElement | null;
    if (!form) return false;
    setIsSubmitting(true);
    const formData = new FormData(form);

    try {
      if (isEditing && user) {
        const data = {
          id: user.id,
          expected_updated_at: user.updated_at,
          full_name: (formData.get("full_name") as string) || null,
          display_name: (formData.get("display_name") as string) || null,
          phone: (formData.get("phone") as string) || null,
          job_title: (formData.get("job_title") as string) || null,
          department: (formData.get("department") as string) || null,
          owner_company_id: selectedCompanyId,
          branch_id: formData.get("branch_id") ? Number(formData.get("branch_id"))
            : selectedCompanyId === user.owner_company_id && user.branch_id && !filteredBranches.some(b => b.id === user.branch_id)
              ? user.branch_id : null,
          status: formData.get("status") as "active" | "inactive" | "suspended",
          notes: (formData.get("notes") as string) || null,
          employee_reference: (formData.get("employee_reference") as string) || null,
        };
        const result = await adminUpdateUserProfile(data);
        if (result.pendingReview) {
          toast.info("Account transfer submitted for independent review. The current scope remains in effect.");
          clearDraft();
          resetDirty();
          if (activeTab?.id) markDirty(activeTab.id, false);
          forceCloseActiveTab();
          return false;
        }
        if (result.success) {
          clearDraft();
          resetDirty();
          if (activeTab?.id) markDirty(activeTab.id, false);
          if (result.data?.changed) {
            toast.success("User profile saved.");
            if (result.warning) toast.warning(result.warning);
            refreshProfileDisplay("Profile saved. Reload this user to see the changes.");
          } else {
            toast.info("No profile changes to save.");
          }
          return true;
        }
        toast.error(result.error || "Failed to update user profile");
        return false;
      }

      if (initialRoleId) {
        if (!initialRole?.is_active || initialRole.is_assignable === false) { toast.error('Choose an available initial role.'); return false; }
        const scopeError = assignmentScopeError(initialRole.role_code, initialRoleScope === 'global' ? null : Number(initialRoleScope), initialRoleBranch ? Number(initialRoleBranch) : null);
        if (scopeError) { setActiveSection("role"); toast.error(scopeError); return false; }
        if (!initialAccess.ready) {
          setActiveSection("role");
          toast.error("Review the initial role and effective access before creating this user.");
          return false;
        }
      }
      creationOperation.current ??= crypto.randomUUID();
      const data = {
        creation_operation_id: creationOperation.current,
        email: formData.get("email") as string,
        temporary_password: sendInvite ? undefined : (formData.get("temporary_password") as string),
        send_invite_email: sendInvite,
        full_name: formData.get("full_name") as string,
        display_name: (formData.get("display_name") as string) || null,
        phone: (formData.get("phone") as string) || null,
        job_title: (formData.get("job_title") as string) || null,
        department: (formData.get("department") as string) || null,
        owner_company_id: formData.get("owner_company_id") ? Number(formData.get("owner_company_id")) : null,
        branch_id: formData.get("branch_id") ? Number(formData.get("branch_id")) : null,
        status: (formData.get("status") as "active" | "inactive" | "suspended") || "active",
        initial_role_id: initialRoleId ? Number(initialRoleId) : null,
        initial_role_scope_company_id: initialRoleScope && initialRoleScope !== "global" ? Number(initialRoleScope) : null,
        initial_role_scope_branch_id: initialRoleBranch ? Number(initialRoleBranch) : null,
        initial_role_global_confirmed: initialRoleScope === "global",
      };
      const result = await createUser(data);
      if (result.success) {
        toast.success(`Account created: #${result.data?.user_profile_id}. ${result.data?.stages.email === "provider_accepted" ? "Setup email accepted by provider; delivery is not yet confirmed." : "Review account setup status."}`);
        if (result.error) toast.warning(result.error);
        form.reset();
        creationOperation.current = null;
        setSendInvite(true);
        setSelectedCompanyId(null);
        setInitialRoleId("");
        setInitialRoleScope("");
        setInitialRoleBranch("");
        clearDraft();
        resetDirty();
        if (activeTab?.id) markDirty(activeTab.id, false);
        return true;
      }
      toast.error(result.error || "Failed to create user");
      return false;
    } catch {
      toast.error("An unexpected error occurred");
      return false;
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSaveAndClose = async () => {
    const success = await handleSave();
    if (success) forceCloseActiveTab();
  };

  const canConfirmRemoval = roleToRemove && canRemoveRole(roleToRemove) && user?.roles.some(row =>
    row.role_id === roleToRemove.role_id && sameRemovalTarget(roleToRemove, row));
  const removalAccess = useAssignmentPreview(canConfirmRemoval && roleToRemove && user
    ? { kind: "revoke", user_profile_id: user.id, user_role_id: roleToRemove.user_role_id }
    : null, roleToRemove ?? undefined, roleToRemove?.assigned_at);
  const handleRemoveRoleConfirm = async () => {
    if (!roleToRemove || !canConfirmRemoval || isRemovingRole || !removalAccess.ready) return;
    setIsRemovingRole(true);
    try {
      const result = await removeRoleFromUser({ user_role_id: roleToRemove.user_role_id });
      if (result.success) {
        toast.success(`Removed ${roleToRemoveLabel} · ${roleToRemoveScope}`);
        if (result.warning) toast.warning(result.warning);
        setConfirmedRoleChange(true);
        setRoleToRemove(null);
        refreshProfileDisplay("Role removed. Reload this user to see the updated assignments.");
      } else {
        toast.error(result.error || "Failed to remove role");
      }
    } catch {
      toast.error("Role removal could not be confirmed. Reload this user before retrying.");
    } finally {
      setIsRemovingRole(false);
    }
  };

  const roleToRemoveLabel = roleToRemove && administratorRoleLabel(roleToRemove.role_code, roleToRemove.role_name);
  const roleToRemoveCompany = roleToRemove?.owner_company_id == null ? null : roleToRemove.scope_company_name
    || companies.find(company => company.id === roleToRemove.owner_company_id)?.legal_name_en
    || `Company #${roleToRemove.owner_company_id}`;
  const roleToRemoveBranch = roleToRemove?.branch_id == null ? null : roleToRemove.scope_branch_name
    || branches.find(branch => branch.id === roleToRemove.branch_id)?.branch_name_en
    || `Branch #${roleToRemove.branch_id}`;
  const roleToRemoveScope = roleToRemove && assignedLocation({
    ...roleToRemove, scope_company_name: roleToRemoveCompany, scope_branch_name: roleToRemoveBranch,
  });

  const assignableRoles = filterAssignableRoles(roles).filter(() => hasPermission(authContext, "users.roles.assign")).filter(r => isGlobalAdmin(authContext) || !["system_admin","group_admin","company_admin"].includes(r.role_code));
  const selectClass =
    "flex h-9 w-full rounded-md border border-input bg-background text-foreground px-3 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-40";

  const assignedRoleColumns: ColumnDef<UserRoleAssignment>[] = [
{id:"role",header:"What · Role",accessorFn:role=>administratorRoleLabel(role.role_code,role.role_name)},
{id:"scope",header:"Where · Company / branch",accessorFn:assignedLocation},
{accessorKey:"assigned_at",header:"Assigned",meta:{filter:{type:"date"}},cell:({row})=>format(new Date(row.original.assigned_at),"d MMM yyyy HH:mm")},
{id:"actions",header:"Actions",enableHiding:false,enableSorting:false,cell:({row})=>!canRemoveRole(row.original)?null:<Button type="button" variant="outline" onClick={()=>setRoleToRemove(row.original)} aria-label={`Remove role ${row.original.role_name}`}>Remove</Button>}];

  return (
    <>
      <ERPRecordWorkspaceForm
        mode={mode}
        title={isViewing ? "View User" : profileReadOnly ? "Manage User Access" : isEditing ? "Edit User Profile" : "New User Account"}
        subtitle={
          user
            ? `${user.display_name ?? user.full_name ?? "Unnamed"} - ${user.email ?? user.user_code ?? ""}`
            : "Provision access credentials for a new employee"
        }
        recordCode={user?.user_code ?? undefined}
        sections={sections}
        activeSection={activeSection}
        onSectionChange={setActiveSection}
        isDirty={isDirty}
        onSave={profileReadOnly ? undefined : handleSave}
        onSaveAndClose={profileReadOnly ? undefined : handleSaveAndClose}
        onRequestClose={handleRequestClose}
        onCancel={isEditing ? handleProfileCancel : undefined}
        isSubmitting={isSubmitting}
        isChildDialogOpen={assignRoleOpen}
      >
        <form id={FORM_ID} onSubmit={(e) => { e.preventDefault(); handleSaveAndClose(); }} onInput={syncDraft} onChange={syncDraft}>

          {/* ── OVERVIEW (edit/view only) ─────────────────────────────── */}
          {mode !== "add" && user && (
            <ERPRecordSectionPanel id="overview" activeId={activeSection} title="User Overview">
              <div className="grid grid-cols-12 gap-4">
                {/* Status + must_change_password banners */}
                {user.can_manage_security && user.must_change_password === true && (
                  <div className="col-span-12 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-300">
                    <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
                    <span>
                      <strong>Password change required.</strong> This user must change their
                      password on next login.
                    </span>
                  </div>
                )}
                {(user.status === "suspended" || user.status === "inactive") && (
                  <div className={cn(
                    "col-span-12 flex items-center gap-2 rounded-lg border px-3 py-2.5 text-sm",
                    user.status === "suspended"
                      ? "border-amber-200 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300"
                      : "border-border bg-muted/30 text-muted-foreground",
                  )}>
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>
                      This account is{" "}
                      <strong>{user.status === "suspended" ? "suspended" : "inactive"}</strong> and
                      cannot access the ERP.
                    </span>
                  </div>
                )}

                {/* Core info grid */}
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Status</Label>
                  <div><StatusChip status={user.status} /></div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">User Code</Label>
                  <div className="text-sm font-mono">{user.user_code ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Full Name</Label>
                  <div className="text-sm">{user.full_name ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Display Name</Label>
                  <div className="text-sm">{user.display_name ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Email</Label>
                  <div className="text-sm text-muted-foreground">{user.email ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Job Title</Label>
                  <div className="text-sm">{user.job_title ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Organization</Label>
                  <div className="text-sm">{user.owner_company?.legal_name_en ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Branch</Label>
                  <div className="text-sm">{user.branch?.branch_name_en ?? EMPTY}</div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Roles Assigned</Label>
                  <div className="text-sm">
                    {user.roles && user.roles.length > 0 ? (
                      <span>{user.roles.length} role{user.roles.length !== 1 ? "s" : ""}</span>
                    ) : (
                      <span className="text-amber-600 text-xs font-medium">No visible roles</span>
                    )}
                  </div>
                </div>
                <div className="col-span-6 space-y-1">
                  <Label className="text-muted-foreground text-xs">Member Since</Label>
                  <div className="text-sm">{format(new Date(user.created_at), "d MMM yyyy")}</div>
                </div>
              </div>
            </ERPRecordSectionPanel>
          )}

          {/* ── AUTHENTICATION (add mode only) ──────────────────────── */}
          {mode === "add" && (
            <ERPRecordSectionPanel id="auth" activeId={activeSection} title="Identity & Authentication">
              <div className="grid grid-cols-12 gap-4">
                <div className="col-span-12 flex items-center justify-between border border-border p-3 rounded-lg bg-muted/30">
                  <div className="space-y-0.5">
                    <Label htmlFor="send_invite" className="cursor-pointer text-xs font-semibold">Send Invite Email</Label>
                    <p className="text-[10px] text-muted-foreground">Automatically dispatch login instructions to the user&apos;s inbox.</p>
                  </div>
                  <Checkbox id="send_invite" checked={sendInvite} onCheckedChange={(v) => { setSendInvite(v === true); writeDraftField("send_invite_email", v === true); }} />
                </div>
                <div className="col-span-12 space-y-1.5">
                  <RequiredLabel htmlFor="email">Email Address</RequiredLabel>
                  <Input type="email" id="email" name="email" required placeholder="user@example.com" />
                </div>
                {!sendInvite && (
                  <div className="col-span-12 space-y-1.5">
                    <RequiredLabel htmlFor="temporary_password">Temporary Password</RequiredLabel>
                    <Input type="password" id="temporary_password" name="temporary_password" required={!sendInvite} placeholder="10+ characters, uppercase, lowercase and digit" minLength={10} maxLength={128} autoComplete="new-password" />
                    <p className="text-[10px] text-muted-foreground">User will be required to change password on first login</p>
                  </div>
                )}
              </div>
            </ERPRecordSectionPanel>
          )}

          {/* ── PROFILE DETAILS ──────────────────────────────────────── */}
          <ERPRecordSectionPanel id="profile" activeId={activeSection} title="Personal Profile">
            <div className="grid grid-cols-12 gap-4">
              <div className="col-span-6 space-y-1.5">
                <RequiredLabel htmlFor="full_name">Full Name</RequiredLabel>
                <Input id="full_name" name="full_name" required defaultValue={getDraftDefault("full_name", user?.full_name ?? "")} disabled={profileReadOnly} />
              </div>
              <div className="col-span-6 space-y-1.5">
                <Label htmlFor="display_name" className="text-muted-foreground text-xs">Display Name</Label>
                <Input id="display_name" name="display_name" defaultValue={getDraftDefault("display_name", user?.display_name ?? "")} disabled={profileReadOnly} />
              </div>
              <div className="col-span-6 space-y-1.5">
                <Label htmlFor="phone" className="text-muted-foreground text-xs">Phone Number</Label>
                <Input id="phone" name="phone" defaultValue={getDraftDefault("phone", user?.phone ?? "")} placeholder="+971 XX XXX XXXX" disabled={profileReadOnly} />
              </div>
              <div className="col-span-6 space-y-1.5">
                <RequiredLabel htmlFor="status">Status</RequiredLabel>
                <select id="status" name="status" defaultValue={getDraftDefault("status", user?.status ?? "active")} disabled={profileReadOnly} className={selectClass}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                  <option value="suspended">Suspended</option>
                </select>
              </div>
              <div className="col-span-6 space-y-1.5">
                <Label htmlFor="job_title" className="text-muted-foreground text-xs">Job Title</Label>
                <Input id="job_title" name="job_title" defaultValue={getDraftDefault("job_title", user?.job_title ?? "")} disabled={profileReadOnly} />
              </div>
              <div className="col-span-6 space-y-1.5">
                <Label htmlFor="department" className="text-muted-foreground text-xs">Department</Label>
                <Input id="department" name="department" defaultValue={getDraftDefault("department", user?.department ?? "")} disabled={profileReadOnly} />
              </div>
              {isEditing && (
                <>
                  <div className="col-span-6 space-y-1.5">
                    <Label htmlFor="employee_reference" className="text-muted-foreground text-xs">Employee Reference</Label>
                    <Input id="employee_reference" name="employee_reference" defaultValue={getDraftDefault("employee_reference", user?.employee_reference ?? "")} disabled={profileReadOnly} />
                  </div>
                  <div className="col-span-6 space-y-1.5">
                    <Label className="text-muted-foreground text-xs">User Code</Label>
                    <Input aria-label="User Code" value={user?.user_code ?? "Auto-generated"} disabled className="font-mono" />
                  </div>
                </>
              )}
              {(isEditing || isViewing) && (
                <div className="col-span-12 space-y-1.5">
                  <Label htmlFor="notes" className="text-muted-foreground text-xs">Notes</Label>
                  <Input id="notes" name="notes" defaultValue={getDraftDefault("notes", user?.notes ?? "")} disabled={profileReadOnly} />
                </div>
              )}
            </div>
          </ERPRecordSectionPanel>

          {/* ── ORGANIZATION ─────────────────────────────────────────── */}
          <ERPRecordSectionPanel id="assignment" activeId={activeSection} title="Organization & Branch Linkage">
            <div className="grid grid-cols-12 gap-4">
              <div className="col-span-6 space-y-1.5">
                <Label htmlFor="owner_company_id" className="text-muted-foreground text-xs">Parent Organization</Label>
                <select
                  id="owner_company_id"
                  name="owner_company_id"
                  value={selectedCompanyId ?? ""}
                  onChange={(e) => { const v = e.target.value ? Number(e.target.value) : null; setSelectedCompanyId(v); writeDraftField("owner_company_id", v ?? ""); }}
                  disabled={profileReadOnly}
                  className={selectClass}
                >
                  <option value="">None / Select company...</option>
                  {profileOptions.companies.map((c) => (
                    <option key={c.id} value={c.id}>{c.legal_name_en} ({c.company_code})</option>
                  ))}
                </select>
              </div>
              <div className="col-span-6 space-y-1.5">
                <Label htmlFor="branch_id" className="text-muted-foreground text-xs">Assigned Branch</Label>
                <select
                  id="branch_id"
                  name="branch_id"
                  defaultValue={getDraftDefault("branch_id", user?.branch_id ?? "")}
                  disabled={profileReadOnly || !selectedCompanyId}
                  className={selectClass}
                >
                  <option value="">None / Select branch...</option>
                  {filteredBranches.map((b) => (
                    <option key={b.id} value={b.id}>{b.branch_name_en} ({b.branch_code})</option>
                  ))}
                </select>
              </div>
            </div>
          </ERPRecordSectionPanel>

          {/* ── INITIAL ROLE (add mode only) ─────────────────────────── */}
          {mode === "add" && (
            <ERPRecordSectionPanel id="role" activeId={activeSection} title="Initial Security Role">
              <div className="grid grid-cols-12 gap-4">
                <div className="col-span-12 space-y-1.5">
                  <Label htmlFor="initial_role_id" className="text-muted-foreground text-xs">Primary Role</Label>
                  <select id="initial_role_id" name="initial_role_id" className={selectClass} value={initialRoleId} onChange={event => {
                    const value=event.target.value;
                    setInitialRoleId(value); setInitialRoleScope(''); setInitialRoleBranch('');
                    writeDraftField('initial_role_id',value); writeDraftField('initial_role_scope_company_id',''); writeDraftField('initial_role_scope_branch_id','');
                  }}>
                    <option value="">No initial role (No business access)</option>
                    {assignableRoles.map((r) => (
                      <option key={r.id} value={r.id}>{administratorRoleLabel(r.role_code, r.role_name)} ({r.role_code})</option>
                    ))}
                  </select>
                </div>
                <div className="col-span-6 space-y-1.5">
                  <Label htmlFor="initial_role_scope_company_id" className="text-muted-foreground text-xs">Role Scope: Company</Label>
                  <select id="initial_role_scope_company_id" name="initial_role_scope_company_id" className={selectClass} value={initialRoleScope} onChange={(e)=>{ setInitialRoleScope(e.target.value); setInitialRoleBranch(""); writeDraftField("initial_role_scope_company_id",e.target.value); writeDraftField("initial_role_scope_branch_id",""); }}>
                    <option value="">Choose scope — no default grant</option>
                    {isGlobalAdmin(authContext) && requiredInitialScope !== "company" && requiredInitialScope !== "branch" && <option value="global">Global System — explicitly authorize all companies and branches</option>}
                    {(requiredInitialScope === "global" ? [] : grantOptions.companies).map((c) => (
                      <option key={c.id} value={c.id}>{c.legal_name_en} ({c.company_code})</option>
                    ))}
                  </select>
                </div>
                <div className="col-span-6 space-y-1.5">
                  <Label htmlFor="initial_role_scope_branch_id" className="text-muted-foreground text-xs">Role Scope: Branch</Label>
                  <select id="initial_role_scope_branch_id" name="initial_role_scope_branch_id" className={selectClass} value={initialRoleBranch} onChange={e => {setInitialRoleBranch(e.target.value);writeDraftField("initial_role_scope_branch_id",e.target.value);}} disabled={!initialRoleId || !initialRoleScope || initialRoleScope==="global" || requiredInitialScope==='company'} required={!!initialRoleId && requiredInitialScope==='branch'}>
                    <option value="">{requiredInitialScope === "branch" ? "Choose a specific branch" : "All branches within the chosen company"}</option>
                    {unavailableBranch && <option value={initialRoleBranch} disabled>Saved branch unavailable</option>}
                    {grantOptions.branches.filter(b=>String(b.owner_company_id)===initialRoleScope).map((b) => (
                      <option key={b.id} value={b.id}>{b.branch_name_en} ({b.branch_code})</option>
                    ))}
                  </select>
                </div>
                <div className="col-span-12 flex gap-2.5 p-3 rounded-lg border border-border bg-muted/20">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-indigo-500 mt-0.5" />
                  <div role="status" className="text-sm space-y-1 wrap-anywhere">
                    {initialRole ? <>
                      <p><strong>What</strong> · {administratorRoleLabel(initialRole.role_code, initialRole.role_name)}</p>
                      <p><strong>Where</strong> · {assignmentLocation(
                        initialRoleScope === 'global' ? 'global' : initialRoleBranch || requiredInitialScope === 'branch' ? 'branch' : 'company',
                        grantOptions.companies.find(company => String(company.id) === initialRoleScope)?.legal_name_en,
                        grantOptions.branches.find(branch => String(branch.owner_company_id) === initialRoleScope && String(branch.id) === initialRoleBranch)?.branch_name_en,
                      )}</p>
                      <p className="text-muted-foreground">{administratorAccessSummary(initialRole.role_code) ?? "Review sensitive permissions before assigning."} Privileged access requires independent approval.</p>
                    </> : <p>No initial role selected. The home company alone grants no business access.</p>}
                  </div>
                </div>
                {unavailableBranch && <p role="alert" className="col-span-12 text-sm text-destructive">
                  The saved branch is unavailable. Select the role scope again.
                </p>}
                <div className="col-span-12"><AssignmentAccessPreview preview={initialAccess} /></div>
              </div>
            </ERPRecordSectionPanel>
          )}

          {/* ── ROLES (edit/view) ────────────────────────────────────── */}
          {mode !== "add" && (
            <ERPRecordSectionPanel id="roles" activeId={activeSection} title="Assigned Roles">
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">Each row is a separate assignment. Check Effective Access for the permissions granted at each scope.</p>
                <ERPDataTable presentation="embedded" tableId={`user.roles:${user?.id}`} resultsLabel="Assigned roles" data={user?.roles ?? []} columns={assignedRoleColumns} enableRowSelection={false}/>
                {inspectPermit && permitReady && (
                  <div className="space-y-2 rounded-md border p-3 text-sm">
                    <p>One-time audited assignment for ALGT / ICAD II only. Includes payroll preparation and submission, reconciliation, payslip and settlement access, and recovery review. Excludes payroll approval and WPS issuance.</p>
                    <AssignmentAccessPreview preview={permitAccess} />
                    <Button type="button" disabled={isSubmitting || !permitAccess.ready} onClick={async () => {
                      setIsSubmitting(true);
                      try {
                        const result = await branchPayrollPermit(true);
                        if (!result.success) throw new Error();
                        setPermitReady(false);
                        toast.success("ICAD II Payroll and Recovery assigned.");
                        router.refresh();
                      } catch {
                        toast.error("Assignment unconfirmed. Reload Roles to check the current grant.");
                      } finally { setIsSubmitting(false); }
                    }}>Assign ICAD II Payroll and Recovery to myself</Button>
                  </div>
                )}
                {canAssignRoles && user && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setAssignRoleOpen(true)}
                    className="gap-1"
                  >
                    + Assign Role
                  </Button>
                )}
              </div>
            </ERPRecordSectionPanel>
          )}

          {/* ── SECURITY ─────────────────────────────────────────────── */}
          {mode !== "add" && (
            <ERPRecordSectionPanel id="security" activeId={activeSection} title="Security" lazyMount>
              {user ? (
                <SecuritySection userProfileId={user.id} permitted={actions?.security === true} readOnly={isViewing} />
              ) : (
                <p className="text-sm text-muted-foreground">Security information unavailable.</p>
              )}
            </ERPRecordSectionPanel>
          )}

          {/* ── EFFECTIVE ACCESS ─────────────────────────────────────── */}
          {mode !== "add" && (
            <ERPRecordSectionPanel id="access" activeId={activeSection} title="Effective Access" lazyMount>
              {user ? (
                <div className="space-y-5">
                  {actions?.employeeLink && <EmployeeIdentityLink profileId={user.id} readOnly={isViewing} />}
                  <UserEffectiveAccessSection userProfileId={user.id} authContext={authContext} assignments={user.roles} />
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">Effective access unavailable.</p>
              )}
            </ERPRecordSectionPanel>
          )}

          {/* ── SECURITY HISTORY ─────────────────────────────────────── */}
          {mode !== "add" && (
            <ERPRecordSectionPanel id="history" activeId={activeSection} title="Security History" lazyMount>
              {user ? (
                <UserSecurityHistorySection userProfileId={user.id} authContext={authContext} />
              ) : (
                <p className="text-sm text-muted-foreground">Security history unavailable.</p>
              )}
            </ERPRecordSectionPanel>
          )}

          {/* ── AUDIT INFO ───────────────────────────────────────────── */}
          {mode !== "add" && (
            <ERPRecordSectionPanel id="audit" activeId={activeSection} title="Audit Information" lazyMount>
              {user ? (
                <div className="grid grid-cols-12 gap-4">
                  <div className="col-span-6 space-y-1">
                    <Label className="text-muted-foreground text-xs">Created At</Label>
                    <div className="text-sm">{format(new Date(user.created_at), "yyyy-MM-dd HH:mm:ss")}</div>
                  </div>
                  <div className="col-span-6 space-y-1">
                    <Label className="text-muted-foreground text-xs">Updated At</Label>
                    <div className="text-sm">{format(new Date(user.updated_at), "yyyy-MM-dd HH:mm:ss")}</div>
                  </div>
                  <div className="col-span-6 space-y-1">
                    <Label className="text-muted-foreground text-xs">Last Admin Update</Label>
                    <div className="text-sm">
                      {user.last_admin_updated_at ? format(new Date(user.last_admin_updated_at), "yyyy-MM-dd HH:mm:ss") : EMPTY}
                    </div>
                  </div>
                  <div className="col-span-6 space-y-1">
                    <Label className="text-muted-foreground text-xs">Preferred Language</Label>
                    <div className="text-sm">{user.preferred_language ?? "en"}</div>
                  </div>
                  <div className="col-span-6 space-y-1">
                    <Label className="text-muted-foreground text-xs">Timezone</Label>
                    <div className="text-sm">{user.timezone ?? "UTC"}</div>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">Audit information available after saving.</p>
              )}
            </ERPRecordSectionPanel>
          )}
        </form>
      </ERPRecordWorkspaceForm>

      {user && canAssignRoles && (
        <AssignRoleDialog
          user={user}
          open={assignRoleOpen}
          onOpenChange={setAssignRoleOpen}
          onSaved={() => setConfirmedRoleChange(true)}
          canAssignGlobal={isGlobalAdmin(authContext)}
          roles={roles}
          companies={grantOptions.companies}
          branches={grantOptions.branches}
        />
      )}

      <AlertDialog open={!!canConfirmRemoval} onOpenChange={(open) => { if (!open && !isRemovingRole) setRoleToRemove(null); }}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Role</AlertDialogTitle>
            <AlertDialogDescription>
              Remove Role immediately removes {roleToRemoveLabel} from this user for {roleToRemoveScope}. Other assignments remain unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AssignmentAccessPreview preview={removalAccess} />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isRemovingRole}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); handleRemoveRoleConfirm(); }}
              disabled={isRemovingRole || !removalAccess.ready}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isRemovingRole ? "Removing..." : "Remove Role"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={profileCancelOpen} onOpenChange={setProfileCancelOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard Profile Edits?</AlertDialogTitle>
            <AlertDialogDescription>Cancel discards the unsaved profile edits. The confirmed role changes remain saved.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Editing</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              setProfileCancelOpen(false);
              clearDraft();
              resetDirty();
              forceCloseActiveTab();
            }}>Discard Profile Edits</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
