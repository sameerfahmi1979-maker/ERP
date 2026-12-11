import { getAuthContext, hasGlobalPermission } from "@/lib/rbac/check";
import { redirect } from "next/navigation";
import { DmsRequiredDocumentRuleForm } from "@/features/common-master-data/dms-required-document-rules/dms-required-document-rule-form";
import { LoadError } from "@/components/erp/load-error";
import { readCommonMasterChoices } from "@/server/queries/common-master-record";

export default async function NewDmsRulePage() {
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "common_md.manage") && !hasGlobalPermission(ctx, "common_md.dms_required_documents.manage")) redirect("/admin/common-master-data/dms-required-documents");
  const [docTypes, companies] = await Promise.all([
    readCommonMasterChoices(supabase => supabase.from("dms_document_types").select("id, type_code, name_en").eq("is_active", true).is("deleted_at", null).order("name_en")),
    readCommonMasterChoices(supabase => supabase.from("owner_companies").select("id, legal_name_en").eq("status", "active").order("legal_name_en")),
  ]);
  if (docTypes === null || companies === null) return <LoadError title="Required document rule choices" retryHref="/admin/common-master-data/dms-required-documents/record/new" />;
  return <DmsRequiredDocumentRuleForm mode="add" authContext={ctx} documentTypes={docTypes} companies={companies} />;
}
