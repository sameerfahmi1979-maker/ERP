import { getAuthContext, hasGlobalPermission } from "@/lib/rbac/check";
import { redirect, notFound } from "next/navigation";
import { getDesignationById } from "@/server/actions/common-master-data/designations";
import { DesignationWorkspaceForm } from "@/features/common-master-data/designations/designation-workspace-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ mode?: string }> };

export default async function DesignationRecordPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { mode: modeParam } = await searchParams;
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "common_md.view") && !hasGlobalPermission(ctx, "common_md.designations.view")) redirect("/admin/common-master-data/designations");
  const numericId = Number(id);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(numericId)) notFound();
  const result = await getDesignationById(numericId);
  const retryHref = `/admin/common-master-data/designations/record/${numericId}${modeParam === "edit" ? "?mode=edit" : ""}`;
  if (!result.success) {
    if (result.kind === "forbidden") redirect("/access-denied");
    if (result.kind === "not_found" || result.kind === "invalid") notFound();
    return <LoadError title="Designation" retryHref={retryHref} />;
  }
  const canManage = hasGlobalPermission(ctx, "common_md.manage") || hasGlobalPermission(ctx, "common_md.designations.manage");
  const mode = modeParam === "edit" && canManage ? "edit" : "view";
  const companies = await readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en, company_code").eq("status", "active").order("legal_name_en"));
  if (companies === null) return <LoadError title="Designation choices" retryHref={retryHref} />;
  return <DesignationWorkspaceForm designation={result.data} mode={mode} authContext={ctx} companies={companies} />;
}
