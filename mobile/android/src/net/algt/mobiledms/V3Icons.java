package net.algt.mobiledms;

import android.content.res.ColorStateList;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;

/** One local, finite vocabulary. ERP-provided names cannot address arbitrary resources or URLs. */
final class V3Icons {
    private V3Icons() {}

    static int id(String name) {
        switch (name == null ? "" : name) {
            case "home": return R.drawable.nav_home;
            case "docs": return R.drawable.nav_documents;
            case "hr": return R.drawable.nav_hr;
            case "chat": return R.drawable.nav_messages;
            case "more": return R.drawable.nav_more;
            case "upload": return R.drawable.v3_scan;
            case "attendance": return R.drawable.v3_attendance;
            case "inbox": return R.drawable.nav_inbox;
            case "radio": return R.drawable.nav_walkie_talkie;
            case "bell": return R.drawable.action_notifications;
            case "clock": return R.drawable.v3_clock;
            case "renewal": return R.drawable.v3_renewal;
            case "check": return R.drawable.v3_check;
            case "chevron": return R.drawable.nav_forward;
            case "search": return R.drawable.v3_search;
            case "download": return R.drawable.v3_download;
            case "share": return R.drawable.v3_share;
            case "offline": return R.drawable.action_offline;
            case "phone": return R.drawable.v3_phone;
            case "camera": return R.drawable.v3_camera;
            case "attach": return R.drawable.v3_attach;
            case "mic": return R.drawable.v3_mic;
            case "send": return R.drawable.v3_send;
            case "plus": return R.drawable.v3_plus;
            case "approve": return R.drawable.v3_approve;
            case "reject": return R.drawable.v3_reject;
            case "filter": return R.drawable.v3_filter;
            case "back": return R.drawable.nav_back;
            case "person": return R.drawable.v3_person;
            case "calendar": return R.drawable.v3_calendar;
            case "refresh": return R.drawable.v3_refresh;
            case "briefcase": return R.drawable.v3_briefcase;
            case "close": return R.drawable.v3_close;
            case "alert": return R.drawable.v3_alert;
            case "trash": return R.drawable.v3_trash;
            case "preview": return R.drawable.v3_preview;
            case "document": case "file": return R.drawable.nav_documents;
            case "task": case "work": return R.drawable.v3_briefcase;
            case "leave": return R.drawable.v3_calendar;
            case "scan": return R.drawable.v3_scan;
            case "notifications": return R.drawable.action_notifications;
            case "employee": return R.drawable.v3_person;
            default: return R.drawable.nav_inbox;
        }
    }

    /** Decorative glyph inside a wider, separately named row or tile. */
    static ImageView view(LauncherActivity a, String name, int sizeDp, int tint) {
        ImageView icon = new ImageView(a);
        icon.setImageResource(id(name));
        icon.setImageTintList(ColorStateList.valueOf(tint));
        icon.setScaleType(ImageView.ScaleType.FIT_CENTER);
        icon.setLayoutParams(new LinearLayout.LayoutParams(a.dp(sizeDp), a.dp(sizeDp)));
        return icon;
    }

    static ImageButton button(LauncherActivity a, String name, String label, Runnable action) {
        return button(a, name, label, action, a.getColor(R.color.erp_primary));
    }

    static ImageButton button(LauncherActivity a, String name, String label, Runnable action, int tint) {
        return actionButton(a, id(name), label, action, tint, a.getColor(R.color.erp_primary_surface));
    }

    static ImageButton actionButton(LauncherActivity a, int drawable, String label, Runnable action,
                                    int tint, int fill) {
        ImageButton icon = new ImageButton(a);
        icon.setImageResource(drawable);
        icon.setImageTintList(ColorStateList.valueOf(tint));
        icon.setScaleType(ImageView.ScaleType.CENTER);
        icon.setMinimumWidth(a.dp(48));
        icon.setMinimumHeight(a.dp(48));
        icon.setPadding(0, 0, 0, 0);
        icon.setContentDescription(label);
        icon.setTooltipText(label);
        icon.setFocusable(true);
        GradientDrawable disc = new GradientDrawable();
        disc.setShape(GradientDrawable.OVAL);
        disc.setColor(fill);
        icon.setBackground(new RippleDrawable(ColorStateList.valueOf((tint & 0x00FFFFFF) | 0x38000000), disc, null));
        icon.setOnClickListener(v -> action.run());
        return icon;
    }
}
