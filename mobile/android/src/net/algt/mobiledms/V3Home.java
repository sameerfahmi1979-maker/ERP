package net.algt.mobiledms;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;
import static net.algt.mobiledms.ErpApi.str;
import static net.algt.mobiledms.LauncherActivity.status;

import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.BitmapDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** Mounted for one foreground Home visit. No task, photo, or capability cache across visits. */
final class V3Home {
    private final LauncherActivity a;
    private final DmsWorkspace.Ticket visit;
    private final LinearLayout body, identity, shortcuts;
    private final FrameLayout floating;
    private final int navy, ink, muted, white, yellow;
    private List<String> suggested;
    private List<String> shown;
    private int columns;
    private View bell;
    private BitmapDrawable unreadDot;

    private static final ThreadPoolExecutor PHOTOS = new ThreadPoolExecutor(0, 1, 10, TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(1), new ThreadPoolExecutor.DiscardOldestPolicy());

    V3Home(LauncherActivity activity) {
        a = activity;
        visit = a.dms.current;
        navy = color(R.color.erp_primary);
        ink = color(R.color.erp_text);
        muted = color(R.color.erp_text_secondary);
        white = color(R.color.erp_panel);
        yellow = color(R.color.erp_yellow);
        identity = a.column();
        body = a.column();
        shortcuts = a.column();
        floating = new FrameLayout(a);
    }

    void show(boolean immediate) {
        if (!visit.visible()) return;
        a.content.setBackgroundColor(color(R.color.erp_surface));
        a.content.setPadding(0, 0, 0, dp(24));
        header();
        a.add(a.content, floating, 0);
        body.setPadding(dp(12), 0, dp(12), 0);
        a.add(a.content, body, 0);
        a.communications.bindShortcuts(this::refreshShortcuts);
        a.add(body, note("Updating your work…"), 22);
        // Incoming file intents take priority over starting the Home request.
        if (immediate) load();
        else body.post(this::load);
    }

    private void load() {
        if (!visit.visible()) return;
        V3Feed.load(a, true, this::display, () -> display(null));
    }

    private void header() {
        LinearLayout top = a.column();
        top.setBackgroundColor(navy);
        top.setPadding(0, dp(10), 0, dp(16));
        LinearLayout brand = MobileUi.brandRow(a, null, () -> {
            if (visit.visible() && a.notificationReady() && a.communications.canOpenNotifications())
                a.communications.openNotifications(a.mobile()::home);
        });
        a.add(top, brand, 0);
        bell = brand.findViewWithTag("v3_bell");
        identity.setOrientation(LinearLayout.HORIZONTAL);
        identity.setGravity(Gravity.CENTER_VERTICAL);
        int inset = dp(compact() ? 12 : 20);
        identity.setPadding(inset, 0, inset, 0);
        String name = str(a.profile, "name").trim();
        if (!name.isEmpty()) identity.addView(a.text(name, 16, 0xffc9d3e2, false),
            new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        a.add(top, identity, 8);
        TextView today = heading("Today", 33, white);
        today.setPadding(inset, 0, inset, 0);
        a.add(top, today, 2);
        a.add(a.content, top, 0);

        View back = new View(a);
        GradientDrawable strip = shape(navy, 0);
        float radius = dp(10);
        strip.setCornerRadii(new float[]{0, 0, 0, 0, radius, radius, radius, radius});
        back.setBackground(strip);
        floating.addView(back, new FrameLayout.LayoutParams(MATCH_PARENT, dp(64)));
        floating.setClipToPadding(false);
        floating.setPadding(0, 0, 0, dp(10));
        shortcuts.setBackground(shape(white, 16));
        shortcuts.setElevation(dp(4));
        shortcuts.setPadding(dp(4), dp(16), dp(4), dp(16));
        FrameLayout.LayoutParams position = new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        position.setMargins(dp(13), 0, dp(13), 0);
        floating.addView(shortcuts, position);
        shortcuts.addOnLayoutChangeListener((v, left, t, right, b, oldLeft, ot, oldRight, ob) -> {
            if (right - left != oldRight - oldLeft) refreshShortcuts();
        });
    }

    private void badge(int unread) {
        if (bell == null) return;
        if (unreadDot != null) bell.getOverlay().remove(unreadDot);
        if (unread == 0) {
            bell.setContentDescription(a.getString(R.string.header_notifications));
            return;
        }
        bell.setContentDescription(unread < 0 ? "Notifications, count unavailable" : "Notifications, " + unread + " unread");
        // brandRow's notification button is a 48dp square, even before its first layout.
        String label = unread < 0 ? "?" : unread > 99 ? "99+" : Integer.toString(unread);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setTypeface(Typeface.DEFAULT_BOLD);
        paint.setTextSize(dp(10));
        paint.setTextAlign(Paint.Align.CENTER);
        int height = dp(16);
        int width = Math.max(height, Math.round(paint.measureText(label)) + dp(6));
        Bitmap badge = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(badge);
        paint.setColor(yellow);
        canvas.drawRoundRect(0, 0, width, height, height / 2f, height / 2f, paint);
        paint.setColor(navy);
        canvas.drawText(label, width / 2f, (height - paint.descent() - paint.ascent()) / 2f, paint);
        unreadDot = new BitmapDrawable(a.getResources(), badge);
        unreadDot.setBounds(dp(48) - width, 0, dp(48), height);
        bell.getOverlay().add(unreadDot);
    }

    private void photo(JSONObject response) {
        long employee = response.optLong("employeeId");
        JSONObject source = response.optJSONObject("photo");
        if (employee <= 0 || source == null || !a.capability("hr")) return;
        int target = dp(54);
        PHOTOS.execute(() -> {
            try {
                visit.require();
                byte[] bytes = visit.api.hrPhoto(visit.owner, visit.epoch, employee, 0, source);
                visit.require();
                BitmapFactory.Options options = new BitmapFactory.Options();
                options.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
                options.inSampleSize = HrV5Rules.sample(options.outWidth, options.outHeight, target);
                if (options.inSampleSize == 0) return;
                options.inJustDecodeBounds = false;
                Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
                if (bitmap == null) return;
                a.runOnUiThread(() -> {
                    if (!visit.visible()) { bitmap.recycle(); return; }
                    ImageView picture = new ImageView(a);
                    picture.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
                    picture.setScaleType(ImageView.ScaleType.CENTER_CROP);
                    picture.setBackground(shape(navy, 14));
                    picture.setClipToOutline(true);
                    picture.setImageBitmap(bitmap);
                    LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(dp(26), dp(26));
                    size.setMarginEnd(dp(8));
                    identity.addView(picture, 0, size);
                });
            } catch (Exception unavailable) {
                // A withheld or superseded portrait leaves the signed-in display name intact.
            }
        });
    }

    private void refreshShortcuts() {
        if (!visit.visible()) return;
        List<String> next = Rules.shortcuts(suggested, a.capability("upload"),
            a.capability("hr") && a.profile.optBoolean("hrAttendanceAvailable"),
            a.mobile().offers(MobileRoute.Destination.INBOX), a.communications.canOpenRadio());
        int available = shortcuts.getWidth();
        if (available == 0) available = dp(a.getResources().getConfiguration().screenWidthDp - 26);
        int min = Math.max(dp(66), (int) Math.ceil(a.text("", 14, ink, true).getPaint().measureText("Attendance")) + dp(4));
        int perRow = Rules.columns(next.size(), available - dp(8), min);
        if (next.equals(shown) && columns == perRow) return;
        shown = next;
        columns = perRow;
        shortcuts.removeAllViews();
        floating.setVisibility(next.isEmpty() ? View.GONE : View.VISIBLE);
        LinearLayout row = null;
        for (int i = 0; i < next.size(); i++) {
            if (i % perRow == 0) row = a.row(shortcuts);
            String code = next.get(i);
            String label = status(code);
            LinearLayout tile = a.column();
            tile.setGravity(Gravity.CENTER_HORIZONTAL);
            tile.setPadding(0, dp(4), 0, dp(4));
            ImageView icon = V3Icons.view(a, code, 32, ink);
            icon.setPadding(dp(13), dp(13), dp(13), dp(13));
            icon.setBackground(shape("upload".equals(code) ? yellow : color(R.color.erp_primary_surface), 16));
            tile.addView(icon, new LinearLayout.LayoutParams(dp(58), dp(58)));
            TextView name = a.text(label, 14, ink, true);
            name.setGravity(Gravity.CENTER);
            name.setIncludeFontPadding(false);
            a.add(tile, name, 6);
            tile.setContentDescription(label);
            tap(tile, () -> {
                switch (code) {
                    case "upload": a.openCaptureFrom(null); break;
                    case "attendance": a.openAttendance(); break;
                    case "inbox": a.mobile().inbox(); break;
                    case "radio": a.communications.openRadio(a.mobile()::home); break;
                }
            });
            row.addView(tile, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        }
    }

    private void display(JSONObject response) {
        if (!visit.visible()) return;
        body.removeAllViews();
        if (response == null) {
            retry("Couldn’t refresh your work. Tap to try again.", a.mobile()::home);
            return;
        }
        if (!a.currentAccessRevision(response)) {
            suggested = new ArrayList<>();
            refreshShortcuts();
            retry("Your access has changed. Tap to refresh.", a::reconnect);
            return;
        }
        JSONArray controls = response.optJSONArray("shortcuts");
        suggested = new ArrayList<>();
        if (controls != null) for (int i = 0; i < controls.length(); i++)
            suggested.add(controls.optString(i));
        refreshShortcuts();
        badge(response.optInt("unread", -1));
        photo(response);
        JSONArray warnings = response.optJSONArray("warnings");
        boolean incomplete = controls == null || warnings == null || warnings.length() > 0
            || response.optBoolean("incomplete");
        Set<String> seen = new HashSet<>();
        boolean moreWork = response.optBoolean("moreWork") && suggested.contains("inbox");
        boolean tasksPartial = section(true, response.optJSONArray("items"), seen, incomplete, moreWork);
        if (moreWork) a.add(body, a.button("View all work", a.mobile()::inbox, false), 8);
        boolean recentPartial = section(false, response.optJSONArray("recent"), seen, incomplete);
        if (incomplete || tasksPartial || recentPartial) retry("Some updates are unavailable.", a.mobile()::home);
    }

    private boolean section(boolean attention, JSONArray rows, Set<String> seen, boolean partial) {
        return section(attention, rows, seen, partial, false);
    }

    private boolean section(boolean attention, JSONArray rows, Set<String> seen, boolean partial, boolean moreWork) {
        TextView title = heading(attention ? "Needs attention" : "Recent activity", 20, ink);
        title.setPadding(dp(5), 0, dp(5), 0);
        a.add(body, title, attention ? 19 : 25);
        LinearLayout panel = a.column();
        GradientDrawable card = shape(white, 11);
        card.setStroke(Math.max(1, dp(.7f)), color(R.color.erp_border));
        panel.setBackground(card);
        a.add(body, panel, 12);
        boolean invalid = rows == null;
        if (rows != null) for (int i = 0; i < rows.length(); i++) {
            JSONObject item = rows.optJSONObject(i);
            String key = str(item, "id").trim(), label = str(item, "title").trim();
            if (key.isEmpty() || label.isEmpty()) { invalid = true; continue; }
            if (!Rules.accept(seen, key, label)) continue;
            if (panel.getChildCount() > 0) {
                View line = new View(a);
                line.setBackgroundColor(color(R.color.erp_border));
                LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(MATCH_PARENT, Math.max(1, dp(.7f)));
                size.setMargins(dp(12), 0, dp(12), 0);
                panel.addView(line, size);
            }
            a.add(panel, task(item, attention), 0);
        }
        if (panel.getChildCount() == 0)
            a.add(panel, note(moreWork ? "Check Inbox for earlier work." : Rules.empty(attention, partial || invalid)), 0);
        return invalid;
    }

    private LinearLayout task(JSONObject item, boolean attention) {
        String area = str(item, "area").toLowerCase(Locale.ROOT);
        String priority = str(item, "priority").toLowerCase(Locale.ROOT);
        String due = str(item, "due").trim();
        String state = status(str(item, "status").trim());
        boolean urgent = item.optBoolean("overdue") || "urgent".equals(priority)
            || "high".equals(priority) || "critical".equals(priority);
        boolean warning = urgent || !due.isEmpty() || "warning".equals(priority);
        JSONObject target = item.optJSONObject("target");
        boolean upload = "uploads".equals(str(target, "taskKind"));
        boolean saved = !attention && upload && Rules.saved(item.optBoolean("filed") ? "Saved" : state,
            target.optLong("documentId"));
        String name = str(item, "icon");
        if (name.isEmpty()) {
            if (area.contains("leave") || area.contains("attendance")) name = "calendar";
            else if (area.contains("doc") || area.equals("dms") || area.contains("renewal")) name = "docs";
            else if (area.contains("fleet") || area.contains("workshop")) name = "briefcase";
            else name = attention ? "inbox" : "bell";
        }
        LinearLayout row = new LinearLayout(a);
        row.setPadding(dp(13), dp(10), dp(11), dp(10));
        row.setMinimumHeight(dp(attention ? 72 : 50));
        row.setGravity(Gravity.CENTER_VERTICAL);
        ImageView icon = V3Icons.view(a, name, 24, ink);
        if (attention) {
            icon.setPadding(dp(10), dp(10), dp(10), dp(10));
            icon.setBackground(shape(warning ? color(R.color.erp_selected) : 0xffeaf0f6, 22));
        }
        int side = dp(attention ? 44 : 24);
        row.addView(icon, new LinearLayout.LayoutParams(side, side));
        LinearLayout text = a.column();
        LinearLayout.LayoutParams flexible = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1);
        flexible.setMarginStart(dp(11));
        flexible.setMarginEnd(dp(6));
        row.addView(text, flexible);
        String title = str(item, "title");
        a.add(text, a.text(title, attention ? 17 : 16, ink, attention), 0);
        String summary = str(item, "summary").trim();
        if (upload) {
            summary = saved ? "" : Rules.filingStatus(state) ? "Filing not confirmed" : state;
        } else if (summary.isEmpty() || summary.equals(title)) {
            summary = state;
        } else if ("approval".equals(str(item, "group")) && !summary.contains(state)) {
            summary = LauncherActivity.join(state, summary);
        }
        if (!due.isEmpty() && !summary.contains(due)) {
            String deadline = Rules.deadline(due, LocalDate.now(ZoneId.of("Asia/Dubai")));
            if (!summary.contains(deadline)) summary = LauncherActivity.join(deadline, summary);
        }
        if (!summary.isEmpty()) {
            TextView hint = a.text(summary, 14, warning ? color(R.color.erp_warning) : muted, false);
            hint.setMaxLines(2);
            hint.setEllipsize(android.text.TextUtils.TruncateAt.END);
            a.add(text, hint, 2);
        }
        if (saved) {
            int green = color(R.color.erp_success);
            TextView label = a.text("Saved", 14, green, false);
            label.setCompoundDrawablesRelativeWithIntrinsicBounds(V3Icons.id("check"), 0, 0, 0);
            label.setCompoundDrawableTintList(ColorStateList.valueOf(green));
            label.setCompoundDrawablePadding(dp(4));
            if (compact()) a.add(text, label, 2);
            else row.addView(label);
        } else row.addView(V3Icons.view(a, "chevron", 17, muted));
        row.setContentDescription(LauncherActivity.join(title, summary, saved ? "Saved" : ""));
        tap(row, () -> V3Inbox.open(a, item, a.mobile()::home));
        return row;
    }

    private void retry(String message, Runnable refresh) {
        LinearLayout row = new LinearLayout(a);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackground(shape(white, 12));
        row.setPadding(0, 0, dp(8), 0);
        row.addView(note(message), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        row.addView(V3Icons.view(a, "refresh", 24, ink));
        row.setContentDescription(message + " Retry");
        tap(row, refresh);
        a.add(body, row, 16);
    }

    private void tap(View view, Runnable action) {
        view.setFocusable(true);
        view.setMinimumHeight(Math.max(dp(48), view.getMinimumHeight()));
        view.setForeground(new RippleDrawable(ColorStateList.valueOf(0x21142744), null, shape(white, 11)));
        view.setOnClickListener(v -> {
            if (v.isAttachedToWindow() && !a.busy && !visit.working && visit.visible()) action.run();
        });
    }

    private TextView heading(String text, int sp, int tint) {
        TextView title = a.text(text, sp, tint, true);
        title.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        title.setIncludeFontPadding(false);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        return title;
    }

    private TextView note(String message) {
        TextView label = a.text(message, 15, muted, false);
        label.setPadding(dp(14), dp(15), dp(14), dp(15));
        label.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        return label;
    }

    private int dp(float value) { return a.dp(value); }
    private int color(int id) { return a.getColor(id); }
    private boolean compact() {
        return a.getResources().getConfiguration().screenWidthDp < 360
            || a.getResources().getConfiguration().fontScale > 1.2f;
    }
    private GradientDrawable shape(int fill, int radius) {
        GradientDrawable background = new GradientDrawable();
        background.setColor(fill);
        background.setCornerRadius(dp(radius));
        return background;
    }

    static final class Rules {
        private Rules() {}

        static boolean filingStatus(String state) {
            return "saved".equalsIgnoreCase(state) || "filed".equalsIgnoreCase(state);
        }

        static boolean saved(String state, long documentId) {
            return documentId > 0 && filingStatus(state);
        }

        static String deadline(String due, LocalDate today) {
            try {
                long days = LocalDate.parse(due).toEpochDay() - today.toEpochDay();
                if (days == 0) return "Due today";
                if (days == 1) return "Due tomorrow";
                if (days > 1 && days <= 14) return "Due in " + days + " days";
            } catch (java.time.format.DateTimeParseException includesTime) {
                // Keep a server-specified time intact.
            }
            return "Due " + due;
        }

        static List<String> shortcuts(List<String> suggested, boolean upload, boolean attendance,
                                      boolean inbox, boolean radio) {
            // An unavailable feed falls back to locally verified grants. An explicit empty response wins.
            List<String> available = new ArrayList<>(4);
            if (upload) available.add("upload");
            if (attendance) available.add("attendance");
            if (inbox) available.add("inbox");
            if (radio) available.add("radio");
            if (suggested != null) available.retainAll(suggested);
            return available;
        }

        static int columns(int count, int width, int minTile) {
            int fit = Math.min(count, width / Math.max(1, minTile));
            return count == 4 && fit == 3 ? 2 : Math.max(1, fit);
        }

        static boolean accept(Set<String> ids, String id, String title) {
            return !id.isEmpty() && !title.isEmpty() && ids.add(id);
        }

        static String empty(boolean attention, boolean partial) {
            if (partial) return attention ? "Some work could not be loaded." : "Recent activity may be incomplete.";
            return attention ? "Nothing needs your attention." : "No recent activity.";
        }
    }
}
