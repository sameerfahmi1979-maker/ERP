import { getAuthContext, hasGlobalPermission } from "@/lib/rbac/check";
import { redirect } from "next/navigation";
import { ApprovalRoleWorkspaceForm } from "@/features/common-master-data/approval-roles/approval-role-workspace-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";

export default async function NewApprovalRolePage() {
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "common_md.manage") && !hasGlobalPermission(ctx, "common_md.approval_roles.manage")) redirect("/admin/common-master-data/approval-roles");
  const [companies, allRoles] = await Promise.all([
    readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en, company_code").eq("status", "active").order("legal_name_en")),
    readCommonMasterChoices(supabase => supabase.from("approval_roles").select("id, role_name, role_code").is("deleted_at", null).eq("is_active", true).order("level_number")),
  ]);
  if (companies === null || allRoles === null) return <LoadError title="Approval role choices" retryHref="/admin/common-master-data/approval-roles/record/new" />;
  return <ApprovalRoleWorkspaceForm mode="add" authContext={ctx} companies={companies} allRoles={allRoles} />;
}
