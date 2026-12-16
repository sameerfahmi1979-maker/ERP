package net.algt.mobiledms;

import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import java.util.function.BooleanSupplier;

/** A single, reflowing list of the actions authorized for the current HR screen. */
final class HrShortcuts {
    private final HrWorkspace owner;
    private final LauncherActivity a;
    private LinearLayout group;

    HrShortcuts(HrWorkspace workspace) {
        owner = workspace;
        a = owner.a;
    }

    static Runnable guarded(HrWorkspace owner, Runnable action) {
        BooleanSupplier ticket = owner.actionTicket();
        return () -> {
            if (!owner.a.busy && ticket != null && ticket.getAsBoolean()) action.run();
        };
    }

    static void bind(HrWorkspace owner, View row, String description, Runnable action) {
        Runnable current = guarded(owner, action);
        row.setContentDescription(description);
        row.setFocusable(true);
        row.setOnClickListener(v -> current.run());
    }

    void add(String iconName, String title, String detail, Runnable action) {
        int line = a.getColor(R.color.erp_border);
        if (group == null) {
            group = a.column();
            group.setBackground(a.ui.surface(a.getColor(R.color.erp_panel), line, false));
            group.setPadding(a.dp(4),a.dp(4),a.dp(4),a.dp(4));
            a.add(a.content,group,12);
        } else {
            View divider = new View(a);
            divider.setBackgroundColor(line);
            LinearLayout.LayoutParams inset = new LinearLayout.LayoutParams(-1,a.dp(1));
            inset.setMarginStart(a.dp(66));
            inset.setMarginEnd(a.dp(12));
            group.addView(divider,inset);
        }
        LinearLayout row = a.row(group);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(a.dp(60));
        row.setPadding(a.dp(10),a.dp(12),a.dp(10),a.dp(12));
        row.setBackground(a.ui.surface(a.getColor(R.color.erp_panel),0,true));
        int navy = a.getColor(R.color.erp_text);
        ImageView icon = V3Icons.view(a,iconName,42,navy);
        GradientDrawable disc = new GradientDrawable();
        disc.setShape(GradientDrawable.OVAL);
        disc.setColor(a.getColor(R.color.erp_primary_surface));
        icon.setBackground(disc);
        int inset = a.dp(10);
        icon.setPadding(inset,inset,inset,inset);
        row.addView(icon);
        LinearLayout captions = a.column();
        captions.setPadding(a.dp(12),0,a.dp(6),0);
        row.addView(captions,new LinearLayout.LayoutParams(0,-2,1));
        a.add(captions,a.text(title,17,navy,true),0);
        int slate = a.getColor(R.color.erp_text_secondary);
        if (!detail.isEmpty()) a.add(captions,a.text(detail,14,slate,false),2);
        row.addView(V3Icons.view(a,"chevron",18,slate));
        bind(owner,row,LauncherActivity.join(title,detail),action);
    }
}
