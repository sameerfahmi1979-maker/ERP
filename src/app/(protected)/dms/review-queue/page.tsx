import { redirect } from "next/navigation";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { canManageBr1ExceptionNotices } from "@/lib/dms/review-queue/br1-exception-notices";
import { readScopeVersion } from "@/lib/reads/scope-version";
import { Br1ExceptionNotices } from "@/features/dms/review-queue/br1-exception-notices";
import { getDmsReviewQueueItems, getDmsReviewQueueCounts,getDmsReviewQueueItem } from "@/server/actions/dms/review-queue";
import { isDmsAiReviewEnabled } from "@/lib/dms/review-queue/review-queue-upsert";
import { ERPPageHeader } from "@/components/erp/page-header";
import { DmsReviewQueuePageClient } from "@/features/dms/review-queue/dms-review-queue-page-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function DmsReviewQueuePage({searchParams}:{searchParams?:Promise<{item_id?:string;f10_open?:string}>}) {
  const authContext = await getAuthContext();

  const canView =
    hasPermission(authContext, "dms.review_queue.view") ||
    hasPermission(authContext, "dms.review_queue.manage") ||
    hasPermission(authContext, "dms.documents.review_ai") ||
    hasPermission(authContext, "dms.admin") ||
    authContext.roleCodes.includes("system_admin");

  if (!canView) {
    redirect("/access-denied");
  }

  const noticeSettings = authContext.profile && canManageBr1ExceptionNotices(authContext)
    ? <Br1ExceptionNotices owner={{authUserId: authContext.profile.auth_user_id, scopeVersion: readScopeVersion(authContext)}}/>
    : null;
  const reviewEnabled = await isDmsAiReviewEnabled();
  const opening=await searchParams??{};

  if (!reviewEnabled) {
    return (
      <div className="p-6 space-y-4">
        <ERPPageHeader
          title="DMS Review Queue"
          description="AI-powered document review queue."
          breadcrumbs={[{ label: "DMS", href: "/dms" }, { label: "Review Queue" }]}
        />
        {noticeSettings}
        <div className="rounded-md border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">
          <p className="font-semibold">DMS Review Queue is not enabled.</p>
          <p className="mt-1">Contact your administrator if document review should be available to your team.</p>
        </div>
      </div>
    );
  }

  const [itemsResult, countsResult] = await Promise.all([
    getDmsReviewQueueItems({ pageSize: 25 }),
    getDmsReviewQueueCounts(),
  ]);
  const requestedId=opening.item_id&&/^[1-9]\d*$/.test(opening.item_id)?Number(opening.item_id):null;
  const target=requestedId&&Number.isSafeInteger(requestedId)?await getDmsReviewQueueItem(requestedId):null;

  const canAdmin =
    hasPermission(authContext, "dms.review_queue.admin") ||
    hasPermission(authContext, "dms.admin") ||
    authContext.roleCodes.includes("system_admin");

  const canManage =
    hasPermission(authContext, "dms.review_queue.manage") ||
    hasPermission(authContext, "dms.documents.review_ai") ||
    hasPermission(authContext, "dms.admin") ||
    authContext.roleCodes.includes("system_admin");

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="DMS Review Queue"

        breadcrumbs={[{ label: "DMS", href: "/dms" }, { label: "Review Queue" }]}
      />

      {noticeSettings}
      <DmsReviewQueuePageClient
        initialItems={itemsResult.data?.items ?? []}
        initialTotal={itemsResult.data?.total ?? 0}
        initialCounts={countsResult.data ?? null}
        initialLoadFailed={!itemsResult.success}
        notificationTarget={target?.success&&target.data?{item:target.data,token:opening.f10_open}:undefined}
        notificationTargetFailed={opening.item_id!==undefined&&(!target?.success||!target.data)}
        canManage={canManage}
        canAdmin={canAdmin}
      />
    </div>
  );
}
