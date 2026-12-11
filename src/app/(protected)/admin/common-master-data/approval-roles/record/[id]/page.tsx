import { getAuthContext, hasGlobalPermission } from "@/lib/rbac/check";
import { redirect, notFound } from "next/navigation";
import { getApprovalRoleById } from "@/server/actions/common-master-data/approval-roles";
import { ApprovalRoleWorkspaceForm } from "@/features/common-master-data/approval-roles/approval-role-workspace-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ mode?: string }> };

export default async function ApprovalRoleRecordPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { mode: modeParam } = await searchParams;
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "common_md.view") && !hasGlobalPermission(ctx, "common_md.approval_roles.view")) redirect("/admin/common-master-data/approval-roles");
  const numericId = Number(id);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(numericId)) notFound();
  const result = await getApprovalRoleById(numericId);
  const retryHref = `/admin/common-master-data/approval-roles/record/${numericId}${modeParam === "edit" ? "?mode=edit" : ""}`;
  if (!result.success) {
    if (result.kind === "forbidden") redirect("/access-denied");
    if (result.kind === "not_found" || result.kind === "invalid") notFound();
    return <LoadError title="Approval role" retryHref={retryHref} />;
  }
  const canManage = hasGlobalPermission(ctx, "common_md.manage") || hasGlobalPermission(ctx, "common_md.approval_roles.manage");
  const mode = modeParam === "edit" && canManage ? "edit" : "view";
  const [companies, allRoles] = await Promise.all([
    readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en, company_code").eq("status", "active").order("legal_name_en")),
    readCommonMasterChoices(supabase => supabase.from("approval_roles").select("id, role_name, role_code").is("deleted_at", null).eq("is_active", true).order("level_number")),
  ]);
  if (companies === null || allRoles === null) return <LoadError title="Approval role choices" retryHref={retryHref} />;
  return <ApprovalRoleWorkspaceForm role={result.data} mode={mode} authContext={ctx} companies={companies} allRoles={allRoles} />;
}
