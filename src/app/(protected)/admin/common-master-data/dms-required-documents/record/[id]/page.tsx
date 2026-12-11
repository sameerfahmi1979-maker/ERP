import { getAuthContext, hasGlobalPermission } from "@/lib/rbac/check";
import { redirect, notFound } from "next/navigation";
import { getDmsRequiredDocumentRuleById } from "@/server/actions/common-master-data/dms-required-document-rules";
import { DmsRequiredDocumentRuleForm } from "@/features/common-master-data/dms-required-document-rules/dms-required-document-rule-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ mode?: string }> };

export default async function DmsRuleRecordPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { mode: modeParam } = await searchParams;
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "common_md.view") && !hasGlobalPermission(ctx, "common_md.dms_required_documents.view")) redirect("/admin/common-master-data/dms-required-documents");
  const numericId = Number(id);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(numericId)) notFound();
  const result = await getDmsRequiredDocumentRuleById(numericId);
  const retryHref = `/admin/common-master-data/dms-required-documents/record/${numericId}${modeParam === "edit" ? "?mode=edit" : ""}`;
  if (!result.success) {
    if (result.kind === "forbidden") redirect("/access-denied");
    if (result.kind === "not_found" || result.kind === "invalid") notFound();
    return <LoadError title="Required document rule" retryHref={retryHref} />;
  }
  const canManage = hasGlobalPermission(ctx, "common_md.manage") || hasGlobalPermission(ctx, "common_md.dms_required_documents.manage");
  const mode = modeParam === "edit" && canManage ? "edit" : "view";
  const [docTypes, companies] = await Promise.all([
    readCommonMasterChoices(supabase => supabase.from("dms_document_types").select("id, type_code, name_en").eq("is_active", true).is("deleted_at", null).order("name_en")),
    readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en").eq("status", "active").order("legal_name_en")),
  ]);
  if (docTypes === null || companies === null) return <LoadError title="Required document rule choices" retryHref={retryHref} />;
  return <DmsRequiredDocumentRuleForm rule={result.data} mode={mode} authContext={ctx} documentTypes={docTypes} companies={companies} />;
}
