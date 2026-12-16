package net.algt.mobiledms;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

final class MobileUi {
    private final LauncherActivity a;
    MobileUi(LauncherActivity activity) { a = activity; }

    private BackRegistration back;
    void systemBack(boolean wanted) {
        if (Build.VERSION.SDK_INT < 33) return;
        if (wanted && back == null) back = new BackRegistration(a);
        else if (!wanted && back != null) { back.remove(); back = null; }
    }

    @android.annotation.TargetApi(33)
    private static final class BackRegistration {
        final android.window.OnBackInvokedDispatcher dispatcher;
        final android.window.OnBackInvokedCallback callback;
        BackRegistration(LauncherActivity activity) {
            dispatcher = activity.getOnBackInvokedDispatcher();
            callback = activity::gestureBack;
            dispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
        }
        void remove() { dispatcher.unregisterOnBackInvokedCallback(callback); }
    }

    static void configureWindow(Activity activity) {
        Window window = activity.getWindow();
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false);
        else window.getDecorView().setSystemUiVisibility(window.getDecorView().getSystemUiVisibility()
            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    static void insets(View root, View footer) {
        final int left = root.getPaddingLeft(), top = root.getPaddingTop();
        final int right = root.getPaddingRight(), bottom = root.getPaddingBottom();
        final Drawable canvas = root.getBackground();
        root.setOnApplyWindowInsetsListener((v, in) -> {
            int l, t, r, b;
            boolean keyboard;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets safe = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets ime = in.getInsets(WindowInsets.Type.ime());
                l = Math.max(safe.left, ime.left); t = Math.max(safe.top, ime.top);
                r = Math.max(safe.right, ime.right); b = Math.max(safe.bottom, ime.bottom);
                keyboard = in.isVisible(WindowInsets.Type.ime());
            } else {
                l = in.getSystemWindowInsetLeft(); t = in.getSystemWindowInsetTop();
                r = in.getSystemWindowInsetRight(); b = in.getSystemWindowInsetBottom();
                keyboard = b > in.getStableInsetBottom();
                if (Build.VERSION.SDK_INT >= 28 && in.getDisplayCutout() != null) {
                    android.view.DisplayCutout cutout = in.getDisplayCutout();
                    l = Math.max(l, cutout.getSafeInsetLeft()); t = Math.max(t, cutout.getSafeInsetTop());
                    r = Math.max(r, cutout.getSafeInsetRight()); b = Math.max(b, cutout.getSafeInsetBottom());
                }
            }
            // Android 15+ draws status icons over the activity. Keep their navy
            // contrast even when the user scrolls Today's header out of view.
            if (v.getPaddingTop() != top + t) {
                if (t == 0) v.setBackground(canvas);
                else {
                    Drawable status = new ColorDrawable(v.getContext().getColor(R.color.erp_primary));
                    Drawable body = canvas != null ? canvas : new ColorDrawable(v.getContext().getColor(R.color.erp_panel));
                    LayerDrawable background = new LayerDrawable(new Drawable[]{body, status});
                    background.setLayerHeight(1, t);
                    background.setLayerGravity(1, Gravity.TOP | Gravity.FILL_HORIZONTAL);
                    v.setBackground(background);
                }
            }
            v.setPadding(left + l, top + t, right + r, bottom + b);
            if (footer != null) footer.setVisibility(keyboard ? View.GONE : View.VISIBLE);
            return in;
        });
    }

    Drawable surface(int fill, int stroke, boolean interactive) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill); shape.setCornerRadius(a.dp(12));
        if (stroke != 0) shape.setStroke(a.dp(1), stroke);
        int ripple = fill == a.getColor(R.color.erp_primary) ? 0x38FFFFFF : 0x24142744;
        return interactive ? new RippleDrawable(ColorStateList.valueOf(ripple), shape, null) : shape;
    }

    ImageButton icon(int drawable, String label, Runnable action) {
        return V3Icons.actionButton(a, drawable, label, action,
            a.getColor(R.color.erp_primary), a.getColor(R.color.erp_primary_surface));
    }

    void header(MobileRoute.Visit visit, Runnable back) {
        // Home scrolls the brand with Today and the quick-action panel.
        if (visit.id == MobileRoute.Id.HOME_PAGE) return;
        Runnable alerts = null;
        if (visit.destination != null && a.profile != null && !visit.id.viewer()
                && visit.id != MobileRoute.Id.NOTIFICATION_CENTER) {
            alerts = () -> {
                if (a.notificationReady())
                    a.communications.openNotifications(() -> a.mobile().destination(visit.destination));
            };
        }
        a.root.addView(brandRow(a, visit.hasBack() ? back : null, alerts),
            new LinearLayout.LayoutParams(-1, -2));
    }

    static LinearLayout brandRow(LauncherActivity a, Runnable back, Runnable alerts) {
        LinearLayout header = new LinearLayout(a);
        header.setGravity(Gravity.CENTER_VERTICAL);
        boolean compact = a.getResources().getConfiguration().screenWidthDp < 360
            || a.getResources().getConfiguration().fontScale > 1.2f;
        int white = a.getColor(R.color.erp_panel);
        int disc = a.getColor(R.color.erp_inverse_surface);
        int inset = a.dp(compact ? 12 : 20);
        header.setPaddingRelative(back == null ? inset : a.dp(8), a.dp(8), inset, a.dp(8));
        header.setMinimumHeight(a.dp(64));
        header.setBackgroundColor(a.getColor(R.color.erp_primary));
        if (back != null) {
            ImageButton previous = V3Icons.actionButton(a, R.drawable.nav_back,
                a.getString(R.string.header_back), back, white, disc);
            header.addView(previous, new LinearLayout.LayoutParams(a.dp(48), a.dp(48)));
        } else {
            ImageView logo = new ImageView(a);
            logo.setImageResource(R.drawable.mobile_dms_icon);
            logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
            GradientDrawable mask = new GradientDrawable();
            mask.setColor(a.getColor(R.color.erp_primary));
            mask.setCornerRadius(a.dp(4));
            logo.setBackground(mask);
            logo.setClipToOutline(true);
            logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            header.addView(logo, new LinearLayout.LayoutParams(a.dp(39), a.dp(36)));
        }
        TextView brand = a.text(a.getString(R.string.app_name), compact ? 17 : 19, white, true);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        brand.setLetterSpacing(-0.015f);
        LinearLayout.LayoutParams flexible = new LinearLayout.LayoutParams(0, -2, 1);
        flexible.setMarginStart(a.dp(compact ? 10 : 14));
        header.addView(brand, flexible);
        if (alerts != null) {
            ImageButton notifications = V3Icons.actionButton(a, R.drawable.action_notifications,
                a.getString(R.string.header_notifications), alerts, white, disc);
            notifications.setTag("v3_bell");
            LinearLayout.LayoutParams target = new LinearLayout.LayoutParams(a.dp(48), a.dp(48));
            target.setMarginStart(a.dp(8));
            header.addView(notifications, target);
            a.communications.bindNotificationButton(notifications);
        }
        return header;
    }

    private void divider(LinearLayout parent) {
        View rule = new View(a);
        rule.setBackgroundColor(a.getColor(R.color.erp_border));
        parent.addView(rule, new LinearLayout.LayoutParams(-1, a.dp(1)));
    }

    View footer(MobileRoute.Visit visit) {
        LinearLayout footer = a.column();
        footer.setBackgroundColor(a.getColor(R.color.erp_panel));
        divider(footer);
        HorizontalScrollView scroll = new HorizontalScrollView(a);
        scroll.setFillViewport(true);
        scroll.setHorizontalScrollBarEnabled(false);
        LinearLayout bar = new LinearLayout(a);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(a.dp(4), a.dp(6), a.dp(4), a.dp(6));
        scroll.addView(bar, new FrameLayout.LayoutParams(-2, -2));
        footer.addView(scroll, new LinearLayout.LayoutParams(-1, -2));
        for (MobileRoute.Destination item : MobileRoute.tabs()) {
            // Chat eligibility arrives asynchronously. Reserve its position
            // in the child order, while keeping unauthorized tabs out of layout.
            if (item != MobileRoute.Destination.CHAT && !a.mobile().offers(item)) continue;
            String label;
            String glyph;
            switch (item) {
                case HOME: label="Home"; glyph="home"; break;
                case DOCUMENTS: label="Docs"; glyph="docs"; break;
                case HR: label="HR"; glyph="hr"; break;
                case CHAT: label="Chat"; glyph="chat"; break;
                case MORE: label="More"; glyph="more"; break;
                default: continue;
            }
            boolean selected = visit.selectedTab() == item;
            int color = a.getColor(selected ? R.color.erp_text : R.color.erp_text_secondary);
            LinearLayout tab = a.column();
            tab.setGravity(Gravity.CENTER);
            tab.setSelected(selected);
            tab.setFocusable(true);
            tab.setMinimumHeight(a.dp(52));
            tab.setMinimumWidth(a.dp(56));
            tab.setOnClickListener(v -> a.navigate(visit, item));
            tab.setBackground(surface(a.getColor(R.color.erp_panel), 0, true));
            String spoken = item == MobileRoute.Destination.DOCUMENTS ? "Documents" : label;
            tab.setContentDescription(spoken);
            FrameLayout badge = new FrameLayout(a);
            if (selected) {
                GradientDrawable pill = new GradientDrawable();
                pill.setCornerRadius(a.dp(16));
                pill.setColor(a.getColor(R.color.erp_selected));
                badge.setBackground(pill);
            }
            ImageView image = V3Icons.view(a, glyph, 24, color);
            badge.addView(image, new FrameLayout.LayoutParams(a.dp(24), a.dp(24), Gravity.CENTER));
            badge.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            tab.addView(badge, new LinearLayout.LayoutParams(a.dp(56), a.dp(30)));
            TextView caption = a.text(label, 13, color, selected);
            caption.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            tab.addView(caption);
            if (item == MobileRoute.Destination.CHAT) {
                View dot = new View(a);
                GradientDrawable circle = new GradientDrawable();
                circle.setShape(GradientDrawable.OVAL);
                circle.setColor(0xff0567c5);
                circle.setStroke(a.dp(1), a.getColor(R.color.erp_panel));
                dot.setBackground(circle);
                FrameLayout.LayoutParams position = new FrameLayout.LayoutParams(a.dp(10), a.dp(10),
                        Gravity.TOP | Gravity.END);
                position.setMarginEnd(a.dp(8));
                badge.addView(dot, position);
                a.communications.bindTabBar(() -> {
                    int unread = a.communications.unreadChat();
                    tab.setVisibility(a.mobile().offers(item) ? View.VISIBLE : View.GONE);
                    dot.setVisibility(unread > 0 ? View.VISIBLE : View.GONE);
                    tab.setContentDescription(unread > 0 ? spoken + ", " + unread + " unread" : spoken);
                });
            }
            bar.addView(tab, new LinearLayout.LayoutParams(-2, -2, 1));
        }
        a.root.addView(footer);
        return footer;
    }
}
