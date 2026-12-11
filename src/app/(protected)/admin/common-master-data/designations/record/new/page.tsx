import { getAuthContext, hasGlobalPermission } from "@/lib/rbac/check";
import { redirect } from "next/navigation";
import { DesignationWorkspaceForm } from "@/features/common-master-data/designations/designation-workspace-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";

export default async function NewDesignationPage() {
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "common_md.manage") && !hasGlobalPermission(ctx, "common_md.designations.manage")) redirect("/admin/common-master-data/designations");
  const companies = await readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en, company_code").eq("status", "active").order("legal_name_en"));
  if (companies === null) return <LoadError title="Designation choices" retryHref="/admin/common-master-data/designations/record/new" />;
  return <DesignationWorkspaceForm mode="add" authContext={ctx} companies={companies} />;
}
