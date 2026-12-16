package net.algt.mobiledms;

import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.os.Build;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import static net.algt.mobiledms.LauncherActivity.join;
import static net.algt.mobiledms.LauncherActivity.status;
import static net.algt.mobiledms.MobileRoute.Id.INBOX_HOME;
import static net.algt.mobiledms.MobileRoute.Id.TASK;
import net.algt.mobiledms.V3InboxRules.Decision;
import net.algt.mobiledms.V3InboxRules.Group;

/** Home and Inbox use one authenticated projection. Only the selected filter survives a new read. */
final class V3Inbox {
    private static final int BATCH = 20;
    private final LauncherActivity a;
    private final Runnable back;
    private Group selected;

    private V3Inbox(LauncherActivity activity, Runnable parent) {
        a = activity;
        back = parent;
    }

    static void show(LauncherActivity a, Runnable back) {
        new V3Inbox(a, back).load();
    }

    private void load() {
        a.dms.onlinePage(INBOX_HOME, back, this::load);
        DmsWorkspace.Ticket visit = a.dms.current;
        if (!visit.visible()) return;
        a.title("Inbox");
        V3Feed.load(a, false, data -> {
            if (!visit.visible()) return;
            if (data == null || data.optJSONArray("items") == null) {
                unavailable();
                return;
            }
            V3InboxRules<JSONObject> rows = read(data);
            selected = rows.initial(selected);
            render(visit, rows, data, BATCH);
        }, () -> {
            if (visit.visible()) unavailable();
        });
    }

    private void unavailable() {
        a.subtitle("The combined inbox couldn’t load.");
        a.action("Try again", this::load, true);
        // During a rolling upgrade, older ERP servers still offer scoped document and HR reads.
        moduleQueues();
    }

    private boolean hasHrQueue() {
        return a.capability("hr") && a.profile != null && a.profile.optBoolean("hrInboxAvailable");
    }

    private void moduleQueues() {
        a.mobile().documentWork();
        if (hasHrQueue()) {
            a.card("HR requests and approvals", "Open your HR inbox", a::hrInbox);
        }
    }

    private static String text(JSONObject obj, String key) {
        Object value = obj == null ? null : obj.opt(key);
        return value instanceof String ? ((String) value).trim() : "";
    }

    private static V3InboxRules<JSONObject> read(JSONObject data) {
        V3InboxRules<JSONObject> rows = new V3InboxRules<>();
        JSONArray items = data.optJSONArray("items");
        JSONArray warnings = data.optJSONArray("warnings");
        if (items == null || warnings == null || warnings.length() > 0 || data.optBoolean("incomplete"))
            rows.incomplete();
        for (int i = 0; items != null && i < items.length(); i++) {
            JSONObject row = items.optJSONObject(i);
            rows.add(text(row, "id"), text(row, "group"), text(row, "title").isEmpty() ? null : row);
        }
        return rows;
    }

    private static String warnings(JSONObject data) {
        JSONArray warnings = data.optJSONArray("warnings");
        Set<String> messages = new LinkedHashSet<>();
        for (int i = 0; warnings != null && i < warnings.length(); i++) {
            Object warning = warnings.opt(i);
            if (warning instanceof String && !((String) warning).trim().isEmpty())
                messages.add(((String) warning).trim());
        }
        return android.text.TextUtils.join("\n", messages);
    }

    private void render(DmsWorkspace.Ticket visit, V3InboxRules<JSONObject> rows, JSONObject data, int limit) {
        if (!visit.visible()) return;
        boolean more = data.optBoolean("more");
        a.content.removeAllViews();
        LinearLayout header = a.row(a.content);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView heading = a.text("Inbox", 26, a.getColor(R.color.erp_text), true);
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        header.addView(heading, new LinearLayout.LayoutParams(0, -2, 1));
        header.addView(V3Icons.button(a, "refresh", "Refresh inbox", () -> {
            if (ready(a, visit)) load();
        }), new LinearLayout.LayoutParams(a.dp(48), a.dp(48)));
        LinearLayout tabs = new LinearLayout(a);
        Configuration config = a.getResources().getConfiguration();
        boolean stack = config.screenWidthDp < 330 || config.fontScale > 1.25f;
        tabs.setOrientation(stack ? LinearLayout.VERTICAL : LinearLayout.HORIZONTAL);
        tabs.setBaselineAligned(false);
        tabs.setBackground(a.ui.surface(a.getColor(R.color.erp_panel), a.getColor(R.color.erp_border), false));
        tabs.setPadding(a.dp(4), a.dp(4), a.dp(4), a.dp(4));
        a.add(a.content, tabs, 12);
        for (Group group : Group.values()) {
            boolean active = group == selected;
            int count = rows.count(group);
            String caption = group.label + (count > 0 ? " (" + count + (more ? "+)" : ")") : "");
            Button tab = a.button(caption, () -> {
                if (!ready(a, visit) || group == selected) return;
                selected = group;
                render(visit, rows, data, BATCH);
            }, false);
            tab.setSelected(active);
            tab.setTextSize(14);
            tab.setTextColor(a.getColor(active ? R.color.erp_primary : R.color.erp_text_secondary));
            tab.setPadding(a.dp(4), a.dp(6), a.dp(4), a.dp(6));
            tab.setBackground(a.ui.surface(a.getColor(active ? R.color.erp_selected : R.color.erp_panel), 0, true));
            tabs.addView(tab, stack ? new LinearLayout.LayoutParams(-1, -2)
                : new LinearLayout.LayoutParams(0, -1, 1));
        }
        if (rows.partial()) {
            String warning = warnings(data);
            TextView note = a.text(warning.isEmpty() ? "Some work couldn’t load. Refresh to check again." : warning,
                14, a.getColor(R.color.erp_warning), true);
            note.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            a.add(a.content, note, 16);
            boolean docs = a.capability("tasks");
            if (docs || hasHrQueue()) {
                String label = docs && hasHrQueue() ? "Document and HR tasks" : docs ? "Document tasks" : "HR requests";
                a.action(label, () -> {
                    if (!ready(a, visit)) return;
                    if (!docs) { a.hrInbox(); return; }
                    a.dms.onlinePage(INBOX_HOME, this::load, this::load);
                    a.title("Tasks");
                    moduleQueues();
                }, false);
            }
        }
        List<JSONObject> visible = rows.items(selected);
        if (visible.isEmpty()) a.subtitle(rows.emptyLabel(selected, more));
        append(visit, rows, visible, data, 0, limit);
    }

    private void append(DmsWorkspace.Ticket visit, V3InboxRules<JSONObject> source, List<JSONObject> rows,
                        JSONObject data, int start, int limit) {
        int end = Math.min(rows.size(), limit);
        for (int i = start; i < end; i++) {
            JSONObject row = rows.get(i);
            String due = text(row, "due");
            String reference = text(row, "reference");
            String subject = join(reference.isEmpty() ? text(row, "area") : reference, status(text(row, "status")));
            String summary = text(row, "summary");
            if (summary.equals(text(row, "title")) || summary.equalsIgnoreCase(text(row, "status"))) summary = "";
            String details = subject.isEmpty() ? summary : subject + (summary.isEmpty() ? "" : "\n" + summary);
            LinearLayout card = a.card(text(row, "title"), details, () -> {
                if (ready(a, visit)) open(a, row, this::load);
            });
            if (card.getChildAt(0) instanceof TextView) {
                TextView label = (TextView) card.getChildAt(0);
                String name = text(row, "icon");
                if (name.isEmpty()) name = selected == Group.APPROVAL ? "approve"
                    : selected == Group.WORK ? "briefcase" : "inbox";
                label.setCompoundDrawablesRelativeWithIntrinsicBounds(V3Icons.id(name), 0, V3Icons.id("chevron"), 0);
                label.setCompoundDrawableTintList(ColorStateList.valueOf(a.getColor(R.color.erp_primary)));
            }
            String priority = text(row, "priority");
            boolean overdue = row.optBoolean("overdue") || "overdue".equals(priority)
                || "Overdue".equalsIgnoreCase(text(row, "status"));
            boolean urgent = overdue || "high".equals(priority) || "urgent".equals(priority) || "critical".equals(priority);
            String emphasis = overdue && !"Overdue".equalsIgnoreCase(text(row, "status")) ? "Overdue"
                : urgent && !overdue ? "High priority" : "";
            if (!due.isEmpty() || !emphasis.isEmpty()) {
                String date = join(emphasis, due.isEmpty() ? "" : "Due " + due);
                TextView label = a.text(date, 14, a.getColor(urgent ? R.color.erp_error : R.color.erp_warning), true);
                icon(a, label, "clock");
                a.add(card, label, 6);
            }
        }
        V3InboxRules.Next next = source.next(selected, end, data.optBoolean("more"));
        if (next == V3InboxRules.Next.DONE) return;
        LinearLayout footer = a.column();
        a.add(a.content, footer, 8);
        boolean local = next == V3InboxRules.Next.LOCAL;
        a.add(footer, a.button(local ? "Show more" : "Load more", () -> {
            if (!ready(a, visit) || footer.getParent() != a.content) return;
            if (local) {
                a.content.removeView(footer);
                append(visit, source, rows, data, end, end + BATCH);
                return;
            }
            Runnable failed = () -> {
                if (visit.visible()) a.message("Couldn’t get the next page. Try Load more again.", true);
            };
            V3Feed.more(a, data, page -> {
                if (!visit.visible()) return;
                if (page == null || page.optJSONArray("items") == null
                        || page.optInt("page") <= data.optInt("page", 1)) {
                    failed.run();
                    return;
                }
                render(visit, read(page), page, end + BATCH);
            }, failed);
        }, false), 0);
    }

    private static boolean ready(LauncherActivity a, DmsWorkspace.Ticket visit) {
        return !a.busy && visit.visible() && !visit.working && a.hrActive();
    }

    /** Trusted native targets can open directly. Decisions always show the reviewed record first. */
    static void open(LauncherActivity a, JSONObject row, Runnable back) {
        if (!a.hrActive()) { a.unlockAndOpen(); return; }
        if (text(row, "id").isEmpty() || text(row, "title").isEmpty()) {
            a.message("That item has changed. Refresh and try again.", true);
            return;
        }
        JSONObject target = row.optJSONObject("target");
        if (target != null && !hasDetails(row) && V3Record.open(a, target, back)) return;
        detail(a, row, back);
    }

    private static boolean hasDetails(JSONObject row) {
        for (String key : new String[]{"actions", "fields", "checklist", "attachments", "comments"}) {
            JSONArray values = row.optJSONArray(key);
            if (values != null && values.length() > 0) return true;
        }
        return false;
    }

    private static void refreshDetail(LauncherActivity a, String id, Runnable back) {
        Runnable retry = () -> refreshDetail(a, id, back);
        a.dms.onlinePage(TASK, back, retry);
        DmsWorkspace.Ticket visit = a.dms.current;
        if (!visit.visible()) return;
        Runnable unavailable = () -> {
            if (!visit.visible()) return;
            a.content.removeAllViews();
            a.title("Work item");
            a.subtitle("This item couldn’t be checked. It may have been completed or reassigned.");
            a.action("Refresh", retry, true);
        };
        V3Feed.load(a, false, data -> resolve(a, visit, id, back, data, unavailable), unavailable);
    }

    // Returning from another screen rechecks the item. A later page requires an explicit tap.
    private static void resolve(LauncherActivity a, DmsWorkspace.Ticket visit, String id, Runnable back,
                                JSONObject data, Runnable unavailable) {
        if (!visit.visible()) return;
        JSONObject current = data == null ? null : read(data).find(id);
        if (current != null) { detail(a, current, back); return; }
        if (data == null || !data.optBoolean("more")) { unavailable.run(); return; }
        a.content.removeAllViews();
        a.title("Work item");
        a.subtitle("This record may be on a later page.");
        a.action("Check next page", () -> {
            if (ready(a, visit))
                V3Feed.more(a, data, next -> resolve(a, visit, id, back, next, unavailable), unavailable);
        }, true);
    }

    private static void detail(LauncherActivity a, JSONObject row, Runnable back) {
        String id = text(row, "id");
        Runnable refresh = () -> refreshDetail(a, id, back);
        a.dms.onlinePage(TASK, back, refresh);
        DmsWorkspace.Ticket visit = a.dms.current;
        if (!visit.visible()) return;
        a.title(text(row, "title"));
        V3Record.render(a, row, refresh);
        JSONArray raw = row.optJSONArray("actions");
        List<String> actions = new ArrayList<>();
        for (int i = 0; raw != null && i < raw.length(); i++) {
            if (raw.opt(i) instanceof String) actions.add(raw.optString(i));
        }
        Decision decision = new Decision(text(row, "group"), text(row, "revision"), actions,
            row.optInt("reasonMinLength", 1));
        if (decision.available.isEmpty() && "decision".equals(text(row.optJSONObject("target"), "kind"))) {
            a.subtitle("There’s no decision available for this item. Refresh to check its status.");
            a.action("Refresh", refresh, true);
        }
        for (String action : decision.available) {
            boolean reject = "reject".equals(action);
            boolean first = "review".equals(action);
            String label = first ? "Review and forward" : reject ? "Reject" : "Approve";
            if (first) a.subtitle("Another reviewer makes the final decision.");
            Button button = a.button(label, () -> {
                if (!ready(a, visit) || decision.sent()) return;
                confirm(a, visit, row, action, label, decision, back);
            }, !reject);
            if (reject) button.setTextColor(a.getColor(R.color.erp_error));
            icon(a, button, reject ? "reject" : first ? "chevron" : "approve");
            a.add(a.content, button, 12);
        }
    }

    private static void icon(LauncherActivity a, TextView label, String name) {
        label.setCompoundDrawablesRelativeWithIntrinsicBounds(V3Icons.id(name), 0, 0, 0);
        label.setCompoundDrawablePadding(a.dp(8));
        label.setCompoundDrawableTintList(ColorStateList.valueOf(label.getCurrentTextColor()));
    }

    private static void confirm(LauncherActivity a, DmsWorkspace.Ticket visit, JSONObject row, String action,
                                String label, Decision decision, Runnable back) {
        boolean reject = "reject".equals(action);
        int min = decision.minimum;
        LinearLayout form = a.column();
        form.setPadding(a.dp(20), 0, a.dp(20), 0);
        String prompt = min == 1 ? "Reason" : "Reason (at least " + min + " characters)";
        EditText field = reject ? a.field(form, prompt, "", 500,
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE) : null;
        AlertDialog.Builder builder = a.dialogBuilder().setTitle(label + "?")
            .setMessage(join(text(row, "reference"), text(row, "title")))
            .setNegativeButton("Cancel", null).setPositiveButton(label, null);
        if (reject) builder.setView(form);
        AlertDialog dialog = builder.create();
        dialog.setOnShowListener(shown -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            if (!ready(a, visit)) return;
            String reason = field == null ? "" : a.value(field);
            if (!decision.begin(action, reason)) {
                if (field != null && !decision.sent()) {
                    field.setError(min == 1 ? "Enter a reason." : "Enter at least " + min + " characters.");
                    field.requestFocus();
                }
                return;
            }
            dialog.dismiss();
            V3Feed.decide(a, row, action, reason, back);
        }));
        a.showTrackedDialog(dialog);
    }
}
