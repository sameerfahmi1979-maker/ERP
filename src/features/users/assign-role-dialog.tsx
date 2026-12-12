"use client";

import { useState, useMemo } from "react";
import { ERPChildDialogForm } from "@/components/erp/erp-child-dialog-form";
import { ERPCombobox } from "@/components/erp/combobox";
import { MultiSelectCombobox } from "@/components/erp/multi-select-combobox";
import { ShieldCheck, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import type { UserDirectoryRecord, UserRoleOption } from "@/server/queries/users";
import type { UserCompanyOption, UserBranchOption } from "@/lib/users/scope-options";
import { assignRoleToUser } from "@/server/actions/users";
import { assignRoleToBranches } from "@/server/actions/users/branch-assignments";
import { administratorScope, administratorRoleLabel, administratorAccessSummary, assignmentScopeError } from "@/lib/rbac/administrator-policy";
import { RequiredLabel } from "@/components/erp/required-label";
import { AssignmentAccessPreview, useAssignmentPreview } from "./assignment-access-preview";
import { assignmentLocation } from "./assignment-summary";

// High-privilege role codes that warrant a warning
const HIGH_PRIVILEGE_ROLE_CODES = new Set([
  "system_admin",
  "group_admin",
  "company_admin",
  "branch_admin",
]);

type AssignRoleDialogProps = {
  user: UserDirectoryRecord;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
  roles?: UserRoleOption[];
  canAssignGlobal?: boolean;
  companies?: UserCompanyOption[];
  branches?: UserBranchOption[];
};

function filterAssignableRoles(roles: UserRoleOption[]): UserRoleOption[] {
  return roles.filter((r) => r.is_active && r.is_assignable !== false);
}

export function AssignRoleDialog(props: AssignRoleDialogProps) {
  return props.open ? <AssignRoleDialogFields key={props.user.id} {...props} /> : null;
}

function AssignRoleDialogFields({
  user,
  open,
  onOpenChange,
  onSaved,
  roles = [],
  canAssignGlobal = false,
  companies = [],
  branches = [],
}: AssignRoleDialogProps) {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [reviewRoleId, setReviewRoleId] = useState<string>();
  const [addAnotherScope, setAddAnotherScope] = useState(false);
  const [selectedScope, setSelectedScope] = useState<"global" | "company" | "branch" | "">("");
  const [roleId, setRoleId] = useState<string>("");
  const [ownerCompanyId, setOwnerCompanyId] = useState("");
  const [branchIds, setBranchIds] = useState<string[]>([]);

  const assignableRoles = useMemo(() => filterAssignableRoles(roles).filter(r => canAssignGlobal || !["system_admin","group_admin","company_admin"].includes(r.role_code)), [roles, canAssignGlobal]);

  const roleOptions = useMemo(
    () =>
      assignableRoles.map((r) => ({
        value: String(r.id),
        label: administratorRoleLabel(r.role_code, r.role_name),
        code: r.role_code,
      })),
    [assignableRoles],
  );

  // Filter branches by selected company
  const filteredBranches = useMemo(() => {
    if (!ownerCompanyId) return [];
    return branches.filter((b) => String(b.owner_company_id) === ownerCompanyId);
  }, [branches, ownerCompanyId]);

  const companyOptions = useMemo(
    () => companies.map((c) => ({ value: String(c.id), label: `${c.legal_name_en}${c.company_code ? ` (${c.company_code})` : ""}` })),
    [companies],
  );

  const branchOptions = useMemo(() => {
    const labels = filteredBranches.map(b => `${b.branch_name_en}${b.branch_code ? ` (${b.branch_code})` : ""}`);
    const counts = new Map<string, number>();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    return filteredBranches.map(({ id }, index) => ({
      value: String(id),
      label: counts.get(labels[index]) === 1 ? labels[index] : `${labels[index]} · #${id}`,
    }));
  }, [filteredBranches]);

  // Detect high-privilege role selection
  const selectedRole = assignableRoles.find((r) => String(r.id) === roleId);
  const isHighPrivilege = selectedRole && HIGH_PRIVILEGE_ROLE_CODES.has(selectedRole.role_code);
  const company = companyOptions.find(option => option.value === ownerCompanyId);
  const companyId = selectedScope === "global" ? null : Number(ownerCompanyId);
  // Preview only. The native grant checks also inspect current role permissions.
  const individualReview = isHighPrivilege || roleId === reviewRoleId ||
    user.owner_company_id !== companyId || user.branch_id != null;
  const batch = selectedScope === "branch" && branchIds.length > 1;
  const multiSelect = batch || (!!company && !individualReview && branchOptions.length > 1);
  const preview = branchIds.map(id => {
    const option = branchOptions.find(branch => branch.value === id);
    const assigned = user.roles?.some(row => row.role_id === selectedRole?.id &&
      row.owner_company_id === companyId && row.branch_id === Number(id));
    return {
      id,
      location: assignmentLocation("branch", company?.label, option?.label ?? "Branch unavailable"),
      issue: !option ? "Select an available branch" : assigned ? "Already assigned" : null,
    };
  });
  const location = !selectedScope ? "Choose a scope" : batch
    ? `${company?.label} · ${branchIds.length} branches`
    : preview[0]?.location ?? assignmentLocation(selectedScope, company?.label);

  const selectedBranches = selectedScope === "branch" ? branchIds.map(Number) : [null];
  const alreadyAssigned = selectedScope !== "branch" && user.roles?.some(row =>
    row.role_id === selectedRole?.id && row.owner_company_id === companyId && row.branch_id === null);
  const access = useAssignmentPreview(
    selectedRole && selectedScope && (selectedScope === "global" ? canAssignGlobal : company) &&
      selectedBranches.length && selectedBranches.length <= 50 && !alreadyAssigned &&
      !(batch && individualReview) && !preview.some(row => row.issue) &&
      selectedBranches.every(branch => !assignmentScopeError(selectedRole.role_code, companyId, branch))
      ? {
          kind: "assign", user_profile_id: user.id, role_id: selectedRole.id,
          owner_company_id: companyId, branch_ids: selectedBranches,
        }
      : null, undefined, JSON.stringify([user.updated_at, user.roles?.map(row => row.user_role_id)]),
  );

  function resetScope(nextScope: typeof selectedScope) {
    setSelectedScope(nextScope);
    setOwnerCompanyId("");
    setBranchIds([]);
    setAddAnotherScope(false);
  }

  const handleFormSubmit = async () => {
    if (isSubmitting || unconfirmed) return;
    if (!selectedRole) {
      toast.error("Please select a role");
      return;
    }
    if (!selectedScope || (selectedScope === "global" && !canAssignGlobal)) {
      toast.error("Choose an available scope.");
      return;
    }
    if (selectedScope !== "global" && !ownerCompanyId) {
      toast.error("Please select an organization for the role scope");
      return;
    }
    if (selectedScope === "branch" && !branchIds.length) {
      toast.error("Please select a branch for the role scope");
      return;
    }
    if (selectedScope !== "global" && !company) { toast.error("Choose an available company."); return; }
    if (batch && individualReview) { toast.error("Submit each branch separately for review."); return; }
    if (branchIds.length > 50 || new Set(branchIds).size !== branchIds.length) {
      toast.error("Select up to 50 distinct branches.");
      return;
    }
    if (preview.some(row => row.issue)) {
      toast.error("Remove unavailable or already assigned branches before saving.");
      return;
    }
    for (const branch of selectedBranches) {
      const shapeError = assignmentScopeError(selectedRole.role_code, companyId, branch);
      if (shapeError) { toast.error(shapeError); return; }
    }
    if (alreadyAssigned) {
      toast.error("This role is already assigned at the selected scope.");
      return;
    }
    if (!access.ready) return;
    setIsSubmitting(true);
    try {
      const target = { user_profile_id: user.id, role_id: selectedRole.id };
      const result = batch
        ? await assignRoleToBranches({ ...target, owner_company_id: Number(ownerCompanyId), branch_ids: branchIds.map(Number) })
        : await assignRoleToUser({
            ...target, owner_company_id: companyId,
            branch_id: selectedScope === "branch" ? Number(branchIds[0]) : null, is_active: true,
          });
      if (result.pendingReview) {
        toast.info("Role request submitted for independent review. Access has not changed.");
        if (addAnotherScope && selectedScope !== "global") { setOwnerCompanyId(""); setBranchIds([]); }
        else onOpenChange(false);
      } else if (result.success) {
        toast.success(`Assigned ${administratorRoleLabel(selectedRole.role_code, selectedRole.role_name)} · ${location}`);
        if (result.warning) toast.warning(result.warning);
        if (addAnotherScope && selectedScope !== 'global') { setOwnerCompanyId(''); setBranchIds([]); }
        else onOpenChange(false);
        try {
          onSaved?.();
          router.refresh();
        } catch {
          toast.warning("Role assigned. Reload this user to see the assignment.");
        }
      } else {
        if ("reason" in result && result.reason === "unconfirmed") setUnconfirmed(true);
        if ("reason" in result && result.reason === "review_required") setReviewRoleId(roleId);
        toast.error(result.error || "Failed to assign role");
      }
    } catch {
      setUnconfirmed(true);
      toast.error("Assignment unconfirmed. Reload this user before retrying.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <ERPChildDialogForm
      open={open}
      onOpenChange={onOpenChange}
      title={`Assign Role to ${user.full_name || user.display_name || "User"}`}
      subtitle="Choose the role and where it applies."
      icon={<ShieldCheck className="h-5 w-5" />}
      mode="add"
      size="sm"
      isSubmitting={isSubmitting}
      onSubmit={handleFormSubmit}
      submitDisabled={unconfirmed || (batch && individualReview) || (access.enabled && !access.ready)}
      submitLabel={batch ? `Assign to ${branchIds.length} branches` : "Assign Role"}
    >
      <div className="space-y-4">
        {selectedScope && selectedScope !== 'global' && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={addAnotherScope} onChange={event => setAddAnotherScope(event.target.checked)} />
          Keep open to add another company or branch
        </label>}
        {/* High-privilege role warning */}
        {isHighPrivilege && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
            <span>
              <strong>{selectedRole?.role_name}</strong> requires another authorized administrator to approve this request.
            </span>
          </div>
        )}

        <div>
          <RequiredLabel required>Role</RequiredLabel>
          <ERPCombobox ariaLabel="Role"
            value={roleId}
            onValueChange={(v) => {
              const nextRoleId = v == null ? "" : String(v);
              if (nextRoleId === roleId) return;
              setRoleId(nextRoleId);
              // A role may mandate a scope type, never a home company or branch.
              const nextRole = assignableRoles.find(r => String(r.id) === nextRoleId);
              resetScope(administratorScope(nextRole?.role_code ?? "") ?? "");
            }}
            options={roleOptions}
            placeholder="Select role..."
            searchPlaceholder="Search roles..."
            showCode
            required
          />
        </div>

        <div>
          <RequiredLabel htmlFor="scope">Scope</RequiredLabel>
          <ERPCombobox ariaLabel="Scope"
            value={selectedScope}
            disabled={!selectedRole}
            onValueChange={(v) => {
              // Clearing a required selector must never widen the assignment.
              if (v !== "global" && v !== "company" && v !== "branch") return;
              if (v === selectedScope || (v === "global" && !canAssignGlobal)) return;
              resetScope(v);
            }}
            options={[
              { value: "global", label: "Global System — all companies and branches" },
              { value: "company", label: "Company" },
              { value: "branch", label: "Branch" },
            ].filter(option => (option.value !== 'global' || canAssignGlobal) && (!administratorScope(selectedRole?.role_code ?? '') || option.value === administratorScope(selectedRole?.role_code ?? '')))}
            placeholder="Select scope..."
            required
          />
        </div>

        {selectedScope && selectedScope !== "global" && (
          <div>
            <RequiredLabel required>Organization</RequiredLabel>
            <ERPCombobox ariaLabel="Organization"
              value={ownerCompanyId}
              onValueChange={(v) => {
                setOwnerCompanyId(v != null ? String(v) : "");
                setBranchIds([]); // reset all branches when company changes
              }}
              options={companyOptions}
              placeholder="Select organization..."
              searchPlaceholder="Search organizations..."
              required
            />
          </div>
        )}

        {selectedScope === "branch" && (
          <div>
            <RequiredLabel required>{multiSelect ? "Branches" : "Branch"}</RequiredLabel>
            {multiSelect ? (
              <MultiSelectCombobox
                ariaLabel="Branches"
                values={branchIds}
                onValuesChange={values => setBranchIds(values.map(String))}
                options={branchOptions}
                placeholder="Select branches..."
                searchPlaceholder="Search branches..."
                required
              />
            ) : <ERPCombobox ariaLabel="Branch"
              value={branchIds[0] ?? ""}
              onValueChange={(v) => setBranchIds(v == null || v === "" ? [] : [String(v)])}
              options={branchOptions}
              placeholder={ownerCompanyId ? "Select branch..." : "Select an organization first"}
              searchPlaceholder="Search branches..."
              required
            />}
            {company && individualReview && branchOptions.length > 1 && (
              <p className="mt-1 text-xs text-muted-foreground">
                Select one branch at a time. {roleId === reviewRoleId
                  ? "This request needs independent review."
                  : "Each request outside the user’s home scope or for an administrator role needs independent review."}
                {batch && " Remove the other branches to continue."}
              </p>
            )}
            {ownerCompanyId && filteredBranches.length === 0 && (
              <p className="text-xs text-muted-foreground mt-1">
                No branches found for the selected organization.
              </p>
            )}
          </div>
        )}
        {selectedRole && (
          <div role="status" className="rounded-md border bg-muted/30 p-3 text-sm space-y-1 wrap-anywhere">
            <p><strong>What</strong> · {administratorRoleLabel(selectedRole.role_code, selectedRole.role_name)}</p>
            {batch ? (
              <>
                <strong>Where · {preview.length} branches</strong>
                <ul className="list-disc ps-5">
                  {preview.map(row => <li key={row.id}>{row.location}
                    {row.issue && <span className="text-destructive"> · {row.issue}</span>}
                  </li>)}
                </ul>
                <p>All selected branches must pass the access checks before any assignment is saved.</p>
              </>
            ) : <p><strong>Where</strong> · {location}
              {preview[0]?.issue && <span className="text-destructive"> · {preview[0].issue}</span>}
            </p>}
            <p>Other assignments remain unchanged.</p>
            <p className="text-muted-foreground">
              {administratorAccessSummary(selectedRole.role_code) ??
                "Wider access may require independent approval."}
            </p>
          </div>
        )}
        {alreadyAssigned && <p role="alert" className="text-sm text-destructive">Already assigned at this scope.</p>}
        <AssignmentAccessPreview preview={access} locations={batch ? preview.map(row => row.location) : undefined} />
        {unconfirmed && (
          <p role="alert" className="text-sm text-destructive">
            The assignment could not be confirmed. Close this dialog and reload the user to check the saved roles before retrying.
          </p>
        )}
      </div>
    </ERPChildDialogForm>
  );
}
