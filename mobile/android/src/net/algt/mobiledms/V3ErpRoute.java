package net.algt.mobiledms;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Exact relative record routes only. The API must first authorize the target.
 * The ERP independently checks the signed-in web session. No mobile credentials,
 * commands, external URLs, share tokens or arbitrary query parameters travel here.
 */
final class V3ErpRoute {
    private V3ErpRoute() {}

    private static final String ID = "[1-9][0-9]{0,15}";
    private static final String UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
    private static final String MONTH = "[0-9]{4}-(?:0[1-9]|1[0-2])";
    private static final String SCOPE = "scope=" + ID + "[.]" + ID;
    private static final String PAYROLL = "/admin/hr/payroll/";
    private static final String PERIOD = "[?]" + SCOPE + "&month=" + MONTH;
    private static final Pattern LONG_NUMBER = Pattern.compile("[0-9]{16}");
    private static final Pattern DOCUMENT = Pattern.compile("/dms/documents/record/(" + ID + ")");
    // Mirrors work-queue-contract.ts, global-approval-workflows.ts, global-fleet-inbox.ts
    // and the exact destinations accepted by notifications/open.ts.
    private static final Pattern RECORD = Pattern.compile(String.join("|",
        "/dms/review-queue[?]item_id=" + ID,
        "/admin/reports/templates/governance[?]template_id=" + ID,
        "/admin/hr/(?:employees|recruitment/candidates)/record/" + ID +
            "(?:[?]task=(?:leave|attendance|salary|payroll-hold|employee-request|identity|insurance|interview|offer|onboarding)&task_id=" + ID + ")?",
        "/admin/hr/employees/record/" + ID + "[?]section=time",
        "/admin/users#access-review-" + UUID,
        "/admin/hr/actions/pro[?]record=" + ID,
        "/admin/hr/actions/final-settlement[?]" + SCOPE + "&eos=" + ID,
        "/admin/hr/operations/recoveries[?]branch=" + ID + "&month=" + MONTH + "&case=" + ID,
        PAYROLL + "runs" + PERIOD + "&version=" + UUID,
        PAYROLL + "approvals" + PERIOD + "&review=" + UUID,
        PAYROLL + "settlement" + PERIOD + "&review=" + UUID + "(?:&employee=" + ID + "(?:&after=" + ID + ")?)?",
        "/modules/fleet/" + ID + "(?:[?]custodyBefore=" + ID + "|[?]loan=" + ID + "#custody)?",
        "/modules/fleet/operations/" + ID + "(?:[?]review=(?:trip|rental|terms|statement|handover)[.]" + ID + "[.]" + ID + "#fleet-review)?",
        "/modules/fleet/allowances[?]order=" + ID + "(?:#trip-leg-" + ID + ")?",
        "/modules/fleet/time[?]order=" + ID + "&before=" + ID,
        "/modules/workshop[?]asset=" + ID + "(?:&before=" + ID + "(?:#workshop-job-" + ID + ")?)?",
        // New modules can reuse this read-only record pattern without an APK change.
        "/modules/[a-z][a-z0-9-]{0,47}/record/(?:" + ID + "|" + UUID + ")"
    ));

    static String url(String href) {
        if (href == null || href.length() > 256
                || !(DOCUMENT.matcher(href).matches() || RECORD.matcher(href).matches())) return null;
        Matcher large = LONG_NUMBER.matcher(href);
        while (large.find()) if (!DmsRules.positive(Long.parseLong(large.group()))) return null;
        return "https://erp.algt.net" + href;
    }

    static long document(String href) {
        if (href == null) return 0;
        Matcher path = DOCUMENT.matcher(href);
        if (!path.matches()) return 0;
        long value = Long.parseLong(path.group(1));
        return DmsRules.positive(value) ? value : 0;
    }

    // Android JSONObject.optLong accepts truncated doubles and numeric strings.
    static long id(Object value) {
        if (!(value instanceof Integer || value instanceof Long)) return 0;
        long number = ((Number)value).longValue();
        return DmsRules.positive(number) ? number : 0;
    }

    static String taskList(String kind) {
        if ("uploads".equals(kind) || "review".equals(kind)) return "uploads";
        if ("renewals".equals(kind) || "expiring".equals(kind)) return kind;
        return null;
    }

    static boolean requestKind(String kind) {
        return "proposal".equals(kind) || "leave".equals(kind) || "approval".equals(kind);
    }

    static boolean documentRequest(String audience, String kind) {
        if ("missing".equals(kind)) return "mine".equals(audience) || "assigned".equals(audience);
        return "renewal".equals(kind) && "mine".equals(audience);
    }

    static boolean documentDestination(String route, String audience, String kind) {
        if (!documentRequest(audience, kind)) return false;
        return "renewal".equals(kind) ? "renewalRequest".equals(route) : "documentRequest".equals(route);
    }

    static String requestAction(String action) {
        if ("start".equals(action)) return "Start work";
        if ("submit_document".equals(action)) return "Submit evidence";
        if ("fulfil".equals(action)) return "Complete request";
        if ("reject".equals(action)) return "Reject request";
        if ("cancel".equals(action)) return "Cancel request";
        return null;
    }

    static boolean sameDocumentRequest(String audience, String kind, long request, long revision,
                                       Object rowKind, Object rowId, Object rowRevision) {
        return documentRequest(audience, kind) && kind.equals(rowKind)
                && DmsRules.positive(request) && DmsRules.positive(revision)
                && id(rowId) == request && id(rowRevision) == revision;
    }

    // The review flag selects an opening screen only. The HR opening and
    // command still verify current revision, actor and per-action grants.
    static boolean proposalReview(String kind, Object review, boolean granted, long employee, long ownEmployee) {
        return "proposal".equals(kind) && Boolean.TRUE.equals(review) && granted
                && DmsRules.positive(employee) && employee != ownEmployee;
    }

    static boolean serviceAllowed(Object review, long employee, long ownEmployee, boolean ownServices, boolean teamReview) {
        if (!DmsRules.positive(employee)) return false;
        if (Boolean.TRUE.equals(review)) return employee != ownEmployee && teamReview;
        return Boolean.FALSE.equals(review) && employee == ownEmployee && ownServices;
    }
}
