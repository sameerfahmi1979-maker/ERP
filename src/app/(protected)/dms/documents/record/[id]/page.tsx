import { redirect, notFound } from "next/navigation";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { getDmsDocumentRecordData, getDmsNewDocumentDefaults } from "@/server/actions/dms/documents";
import { DmsLoadError } from "@/features/dms/documents/dms-load-error";
import { DmsDocumentRecordForm } from "@/features/dms/documents/dms-document-record-form";
import Link from "next/link";
import {NotificationArrival} from '@/features/notifications/notification-open';
import { dmsRouteId, readDmsEmailDestination } from "@/server/dms-email-open";

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface Props {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ mode?: string; f10_open?: string; notice?: string }>;
}

export default async function DmsDocumentRecordPage({ params, searchParams }: Props) {
  const { id: idStr } = await params;
  const { mode: modeParam, f10_open, notice } = await searchParams;

  const id = dmsRouteId(idStr);
  if (id === null) notFound();

  const authContext = await getAuthContext();

  if (!hasPermission(authContext, "dms.documents.view") && !hasPermission(authContext, "dms.admin")) {
    redirect("/access-denied");
  }
  const destination = notice === undefined ? undefined : await readDmsEmailDestination(authContext, id, notice);
  if (destination === null) notFound();

  const [docResult, defaultsResult] = await Promise.all([
    getDmsDocumentRecordData(id),
    getDmsNewDocumentDefaults(),
  ]);

  if (!docResult.success || !docResult.data) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-4 text-muted-foreground">
        <DmsLoadError subject="this document" />
        <Link href="/dms/documents" className="text-sm underline text-primary">
          Back to All Documents
        </Link>
      </div>
    );
  }

  const canEdit = hasPermission(authContext, "dms.documents.edit") || hasPermission(authContext, "dms.admin");
  let resolvedMode: "edit" | "view" = "view";
  if (modeParam === "edit" && canEdit && !destination) {
    resolvedMode = "edit";
  }

  if (!defaultsResult.success || !defaultsResult.data) {
    return <DmsLoadError subject="document types and categories" />;
  }
  const { documentTypes, categories } = defaultsResult.data;

  return (
    <div className="h-full">
      <NotificationArrival token={destination ? undefined : f10_open} path={`/dms/documents/record/${id}`}/>
      <DmsDocumentRecordForm
        doc={docResult.data}
        mode={resolvedMode}
        authContext={authContext}
        documentTypes={documentTypes}
        categories={categories}
        emailDestination={destination}
      />
    </div>
  );
}
