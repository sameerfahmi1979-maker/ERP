import { DmsLoadError } from "@/features/dms/documents/dms-load-error";
import { getAiIntakeSession } from "@/server/actions/dms/ai-intake";
import { getDmsDocumentTypes } from "@/server/actions/dms/document-types";
import { DmsAiIntakePageClient } from "@/features/dms/intake/dms-ai-intake-page-client";
import { notFound, redirect } from "next/navigation";

export const dynamic = "force-dynamic";

type IntakePageProps = {
  params: Promise<{ sessionCode: string }>;
};

export default async function DmsIntakePage({ params }: IntakePageProps) {
  const { sessionCode } = await params;

  const result = await getAiIntakeSession(sessionCode);
  if (!result.success || !result.data) {
    if (result.readFailure === "denied") redirect("/access-denied");
    if (result.readFailure === "missing") notFound();
    return <DmsLoadError subject="this intake review" />;
  }

  const session = result.data;
  if (session.intake_status === "approved" && session.document_id) {
    redirect(`/dms/documents/record/${session.document_id}`);
  }

  const docTypesResult = await getDmsDocumentTypes({ is_active: true });
  if (!docTypesResult.success || !docTypesResult.data) {
    return <DmsLoadError subject="document types for this review" />;
  }
  const documentTypes = docTypesResult.data;

  return <DmsAiIntakePageClient session={session} documentTypes={documentTypes} />;
}
