package net.algt.mobiledms;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.view.Gravity;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.function.BooleanSupplier;
import static net.algt.mobiledms.ErpApi.object;
import static net.algt.mobiledms.ErpApi.str;
import static net.algt.mobiledms.LauncherActivity.first;
import static net.algt.mobiledms.LauncherActivity.join;
import static net.algt.mobiledms.LauncherActivity.status;
import static net.algt.mobiledms.V3ErpRoute.id;

/** A plain-data presentation of an authorized work item. The owning workflow
 * always rechecks the original record and decides which writes are available. */
final class V3Record {
    private V3Record() {}

    static void render(LauncherActivity a, JSONObject row, Runnable back) {
        String reference = join(text(row, "area"), text(row, "reference"));
        String state = status(text(row, "status"));
        String summary = text(row, "summary");
        LinearLayout card = a.card(first(reference, first(state, "Details")),
                summary.equals(text(row, "title")) ? "" : summary, null);
        if (!reference.isEmpty() && !state.equalsIgnoreCase(summary)) a.detail(card, "Status", state);
        String priority = text(row, "priority");
        if (!"normal".equals(priority)) a.detail(card, "Priority", status(priority));
        a.detail(card, "Due", text(row, "due"));
        a.detail(card, "Opened", text(row, "opened"));
        a.detail(card, "Requested by", text(row, "requester"));
        a.detail(card, "Assigned to", text(row, "assignee"));
        a.detail(card, "Company", text(row, "company"));
        a.detail(card, "Branch", text(row, "branch"));
        a.detail(card, "Evidence", text(row, "evidence"));
        JSONArray fields = row.optJSONArray("fields");
        for (int i = 0; fields != null && i < fields.length(); i++) {
            JSONObject field = fields.optJSONObject(i);
            String label = text(field, "label");
            if (!label.isEmpty()) a.detail(card, label, text(field, "value"));
        }

        checklist(a, row.optJSONArray("checklist"));
        BooleanSupplier current = a.communicationsViewTicket();
        JSONArray attachments = row.optJSONArray("attachments");
        boolean shown = false;
        for (int i = 0; attachments != null && i < attachments.length(); i++) {
            JSONObject file = attachments.optJSONObject(i);
            long document = file == null ? 0 : id(file.opt("documentId"));
            if (document == 0 || !a.capability("view")) continue;
            if (!shown) { a.section("Attachments"); shown = true; }
            a.card(first(text(file, "label"), "Document #" + document), "View document", () -> {
                if (current.getAsBoolean() && a.capability("view")) a.document(document, back);
            });
        }
        JSONArray comments = row.optJSONArray("comments");
        shown = false;
        for (int i = 0; comments != null && i < comments.length(); i++) {
            JSONObject comment = comments.optJSONObject(i);
            String body = text(comment, "text");
            if (body.isEmpty()) continue;
            if (!shown) { a.section("Comments"); shown = true; }
            a.card(first(join(text(comment, "author"), text(comment, "at")), "Comment"), body, null);
        }

        JSONObject target = row.optJSONObject("target");
        String label = destination(a, target);
        if (label != null) {
            a.action(label, () -> {
                if (current.getAsBoolean() && !open(a, target, back))
                    a.message("This record is no longer available. Refresh your work.", true);
            }, false);
        } else if ("workflow".equals(text(target, "kind"))) {
            a.subtitle("This workflow needs a newer link. Refresh your work or use ERP on the web.");
        }
    }

    private static String text(JSONObject data, String key) {
        if (data == null || !(data.opt(key) instanceof String)) return "";
        return str(data, key).trim();
    }

    private static void checklist(LauncherActivity a, JSONArray items) {
        LinearLayout section = null;
        for (int i = 0; items != null && i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            String label = text(item, "label");
            if (label.isEmpty() || !(item.opt("done") instanceof Boolean)) continue;
            if (section == null) section = a.card("Checklist", "", null);
            boolean done = item.optBoolean("done");
            check(a, section, label, done ? "Done" : "Pending", done);
        }
    }

    static void check(LauncherActivity a, LinearLayout section, String label, String state, boolean done) {
        LinearLayout line = a.row(section);
        line.setGravity(Gravity.CENTER_VERTICAL);
        line.setPadding(0, a.dp(8), 0, 0);
        line.addView(V3Icons.view(a, done ? "check" : "clock", 20,
                a.getColor(done ? R.color.erp_success : R.color.erp_warning)));
        TextView caption = a.text(join(state, label), 15, a.getColor(R.color.erp_text), false);
        caption.setPaddingRelative(a.dp(10), 0, 0, 0);
        line.addView(caption, new LinearLayout.LayoutParams(0, -2, 1));
    }

    // Only locally bound callbacks from an authorized workflow are executable.
    // An absent offer never creates a disabled or speculative control.
    static void taskActions(LauncherActivity a, Runnable start, Runnable complete, Runnable attach,
                            Runnable capture, Runnable reject, Runnable cancel) {
        DmsWorkspace ui = a.dms;
        DmsWorkspace.Ticket visit = ui.current;
        if (visit == null || !visit.visible()) return;
        if (start != null) ui.action("Start work", start, true);
        if (complete != null) ui.action("Complete request", complete, true);
        if (attach != null || capture != null) {
            V3DocTools tools = new V3DocTools(a, a.content, true);
            if (attach != null) tools.shortcut("attach", "Attach document",
                    () -> { if (visit.visible() && !visit.working) attach.run(); });
            if (capture != null) tools.shortcut("camera", "Photo or file",
                    () -> { if (visit.visible() && !visit.working) capture.run(); });
        }
        if (reject != null || cancel != null) {
            V3DocTools.Menu menu = new V3DocTools.Menu();
            if (reject != null) menu.add("Reject request", reject);
            if (cancel != null) menu.add("Cancel request", cancel);
            ui.action("More options", () -> menu.open(a, "Request options"), false);
        }
    }

    private static int page(JSONObject target) {
        if (!target.has("page")) return 1;
        long value = id(target.opt("page"));
        return value <= 100000 ? (int)value : 0;
    }

    private static String task(LauncherActivity a, JSONObject target) {
        if (!a.capability("tasks") || id(target.opt("id")) == 0) return null;
        String list = V3ErpRoute.taskList(str(target, "taskKind"));
        if ("renewals".equals(list) && a.capability("renewals")) return list;
        if ("uploads".equals(list) && !text(target, "sessionCode").isEmpty()
                && (a.capability("upload") || a.capability("review") || a.capability("view"))) return list;
        return null;
    }

    // There is no server-provided method, intent, or arbitrary action code.
    private static String destination(LauncherActivity a, JSONObject t) {
        if (t == null) return null;
        String kind = str(t, "kind");
        switch (kind) {
            case "document":
                return id(t.opt("documentId")) > 0 && a.capability("view") ? "View document" : null;
            case "documentRequest": case "renewalRequest":
                return a.capability("view") && a.dms.enabled("requests") && t.has("page") && page(t) > 0
                        && id(t.opt("id")) > 0 && id(t.opt("revision")) > 0
                        && V3ErpRoute.documentDestination(kind, str(t, "audience"), str(t, "requestKind"))
                        ? "View document request" : null;
            case "workflow":
                if (V3ErpRoute.document(str(t, "href")) > 0 && a.capability("view")) return "View document";
                return V3ErpRoute.url(str(t, "href")) != null ? "Open record in ERP" : null;
            case "notification": return id(t.opt("notificationId")) > 0 ? "Open notification" : null;
            case "dmsTask":
                if (V3ErpRoute.taskList(str(t, "taskKind")) == null || page(t) == 0) return null;
                String list = task(a, t);
                if ("renewals".equals(list)) return "Review renewal";
                if ("uploads".equals(list)) return "Open upload";
                return id(t.opt("documentId")) > 0 && a.capability("view") ? "View document" : null;
            case "hrRequest": case "hrOperation": case "hrService": case "myLeave":
                if (!a.capability("hr") || id(t.opt("employeeId")) == 0 || id(t.opt("id")) == 0) return null;
                if ("hrOperation".equals(kind)) {
                    String record = str(t, "recordKind");
                    return "assignments".equals(record) ? "View assignment" : "blocks".equals(record) ? "View restriction" : null;
                }
                if (!HrRules.validRevision(str(t, "revision"))) return null;
                if ("myLeave".equals(kind)) return page(t) > 0 ? "View leave request" : null;
                if ("hrService".equals(kind)) return "Open service request";
                return V3ErpRoute.requestKind(str(t, "requestKind")) ? "Open HR request" : null;
            default: return null;
        }
    }

    static boolean open(LauncherActivity a, JSONObject target, Runnable back) {
        if (!a.hrActive()) return false;
        String label = destination(a, target);
        if (label == null) return false;
        String kind = str(target, "kind");
        switch (kind) {
            case "workflow":
                String href = str(target, "href");
                long document = V3ErpRoute.document(href);
                if (document > 0 && a.capability("view")) a.document(document, back);
                else return web(a, href);
                break;
            case "document": a.document(id(target.opt("documentId")), back); break;
            case "documentRequest": case "renewalRequest": documentRequest(a, target, back); break;
            case "dmsTask":
                String list = task(a, target);
                if (list == null) a.document(id(target.opt("documentId")), back);
                else a.mobile().reopenTask(CaptureOrigin.task(a.routeScope(), list, page(target), target), back);
                break;
            case "notification":
                if (!a.notificationReady()) return false;
                NotificationWorkspace.openPersonal(a, id(target.opt("notificationId")), back);
                break;
            case "hrRequest": case "hrOperation": case "hrService": case "myLeave":
                a.openV3Request(target, back);
                break;
            default: return false;
        }
        return true;
    }

    private static void documentRequest(LauncherActivity a, JSONObject target, Runnable back) {
        DmsWorkspace dms = a.dms;
        String audience = str(target, "audience"), kind = str(target, "requestKind");
        long request = id(target.opt("id")), revision = id(target.opt("revision"));
        if (!dms.page("Document request #" + request, back, () -> open(a, target, back))) return;
        dms.read(DmsApi.cmd("documentRequests", "audience", audience, "page", page(target)), data -> {
            for (JSONObject row : DmsApi.rows(data, "rows")) {
                if (V3ErpRoute.sameDocumentRequest(audience, kind, request, revision,
                        row.opt("kind"), row.opt("id"), row.opt("revision"))) {
                    dms.requests.detail(row, back, () -> open(a, target, back));
                    return;
                }
            }
            a.message("This request changed. Refresh your work to check its current status.", true);
            dms.action("Refresh work", back, true);
        });
    }

    /** Browser sign-in and record access remain with the protected ERP route.
     * Only a target from the signed-in API resolution may reach this method. */
    static boolean web(LauncherActivity a, String href) {
        String url = V3ErpRoute.url(href);
        if (url == null || !a.hrActive()) return false;
        try {
            a.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE));
            return true;
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            a.message("A browser is required to open this ERP record.", true);
            return false;
        }
    }

    static void openHr(HrWorkspace h, JSONObject target, Runnable back) {
        LauncherActivity a = h.a;
        String label = destination(a, target);
        if (label == null) return;
        long employee = id(target.opt("employeeId")), request = id(target.opt("id"));
        String revision = str(target, "revision");
        h.page(label, back);
        h.access(access -> {
            switch (str(target, "kind")) {
                case "hrService":
                    if (!V3ErpRoute.serviceAllowed(target.opt("review"), employee, h.ownEmployee,
                            h.canOwn("services"), h.can("serviceReview"))) break;
                    h.services.opening(employee, request, revision, back);
                    return;
                case "hrOperation":
                    if (employee != h.ownEmployee || !h.canOwn("work")) break;
                    h.work.detail(employee, "operationDetail", str(target, "recordKind"), request, back);
                    return;
                case "hrRequest":
                    String kind = str(target, "requestKind");
                    boolean review = V3ErpRoute.proposalReview(kind, target.opt("review"),
                            h.can("approvalsProposal"), employee, h.ownEmployee);
                    if ("proposal".equals(kind) && !review && !(Boolean.FALSE.equals(target.opt("review"))
                            && employee == h.ownEmployee && h.can("requests"))) break;
                    h.requestOpening(object("id", request, "kind", kind,
                            "employeeId", employee, "revision", revision), back, review);
                    return;
                case "myLeave":
                    if (employee == h.ownEmployee && h.can("leave")) {
                        leave(h, employee, request, revision, page(target), back);
                        return;
                    }
                    break;
                default: break;
            }
            a.message("This record is no longer available with your HR access.", true);
        });
    }

    private static void leave(HrWorkspace h, long employee, long request, String revision, int page, Runnable back) {
        LauncherActivity a = h.a;
        h.page("Leave request #" + request, back);
        JSONObject command = object("op", "leaveRequests", "employeeId", employee, "page", page);
        h.route(command);
        h.get("Checking leave request", command, result -> {
            JSONArray rows = result.getJSONArray("rows");
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i);
                if (request != id(row.opt("id")) || !revision.equals(str(row, "revision"))) continue;
                LinearLayout card = a.card(text(row, "label"), status(text(row, "status")), null);
                a.detail(card, "From", text(row, "startDate"));
                a.detail(card, "To", text(row, "endDate"));
                if (Boolean.TRUE.equals(row.opt("canCancel")))
                    a.action("Cancel request", () -> h.cancelLeave(employee, row, page), false);
                return;
            }
            a.message("This request changed. Refresh your work to check its current status.", true);
            a.action("Refresh work", back, true);
        });
    }
}
