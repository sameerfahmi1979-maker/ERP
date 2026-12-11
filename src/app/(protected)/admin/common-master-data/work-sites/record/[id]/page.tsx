import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { redirect, notFound } from "next/navigation";
import { getWorkSiteById } from "@/server/actions/common-master-data/work-sites";
import { WorkSiteWorkspaceForm } from "@/features/common-master-data/work-sites/work-site-workspace-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";
import { canManageWorkSite } from "@/lib/master-data/work-site-permissions";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ mode?: string }> };

export default async function WorkSiteRecordPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { mode: modeParam } = await searchParams;
  const ctx = await getAuthContext();
  if (!hasPermission(ctx, "common_md.view") && !hasPermission(ctx, "common_md.work_sites.view")) redirect("/admin/common-master-data/work-sites");
  const numericId = Number(id);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(numericId)) notFound();
  const result = await getWorkSiteById(numericId);
  const retryHref = `/admin/common-master-data/work-sites/record/${numericId}${modeParam === "edit" ? "?mode=edit" : ""}`;
  if (!result.success) {
    if (result.kind === "forbidden") redirect("/access-denied");
    if (result.kind === "not_found" || result.kind === "invalid") notFound();
    return <LoadError title="Work site" retryHref={retryHref} />;
  }
  const canManage = canManageWorkSite(ctx, result.data);
  const mode = modeParam === "edit" && canManage ? "edit" : "view";
  const companies = await readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en, company_code").eq("status", "active").order("legal_name_en"));
  if (companies === null) return <LoadError title="Work site choices" retryHref={retryHref} />;
  return <WorkSiteWorkspaceForm site={result.data} mode={mode} authContext={ctx} companies={companies} />;
}
