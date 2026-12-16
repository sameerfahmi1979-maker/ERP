package net.algt.mobiledms;

import android.graphics.Color;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import java.util.ArrayList;
import java.util.function.Consumer;

/** Compact document actions. A permission change or a retired screen invalidates its callbacks. */
final class V3DocTools {
    private final LauncherActivity a;
    private final DmsWorkspace.Ticket owner;
    private final LinearLayout row;

    V3DocTools(LauncherActivity a, LinearLayout parent) {
        this(a, parent, false);
    }

    V3DocTools(LauncherActivity a, LinearLayout parent, boolean shortcuts) {
        this.a = a;
        owner = a.dms.current;
        if (shortcuts) {
            // Keep every touch target reachable in split screen and at large text sizes.
            HorizontalScrollView scroll = new HorizontalScrollView(a);
            scroll.setFillViewport(true);
            a.add(parent, scroll, 0);
            row = new LinearLayout(a);
            scroll.addView(row, -2, -2);
        } else row = a.row(parent);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, a.dp(6), 0, a.dp(6));
    }

    private boolean active() {
        return !a.busy && owner != null && owner.visible();
    }

    private ImageView icon(String name, String title, Runnable click) {
        ImageView view = V3Icons.view(a, name, 24, a.getColor(R.color.erp_primary));
        view.setPadding(a.dp(11), a.dp(11), a.dp(11), a.dp(11));
        view.setContentDescription(title);
        view.setTooltipText(title);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        view.setScaleType(ImageView.ScaleType.FIT_CENTER);
        view.setBackground(a.ui.surface(a.getColor("upload".equals(name)
            ? R.color.erp_yellow : R.color.erp_primary_surface), 0, true));
        view.setFocusable(true);
        view.setOnClickListener(v -> { if (active()) click.run(); });
        return view;
    }

    void button(String name, String title, Runnable click) {
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(a.dp(48), a.dp(48));
        if (row.getChildCount() > 0) size.setMarginStart(a.dp(6));
        row.addView(icon(name, title, click), size);
    }

    void shortcut(String name, String title, Runnable click) {
        LinearLayout cell = a.column();
        cell.setGravity(Gravity.CENTER_HORIZONTAL);
        ImageView image = icon(name, title, click);
        image.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        image.setFocusable(false);
        image.setLongClickable(false);
        image.setClickable(false);
        cell.addView(image, new LinearLayout.LayoutParams(a.dp(48), a.dp(48)));
        android.widget.TextView label = a.text(title, 13, a.getColor(R.color.erp_text), true);
        label.setGravity(Gravity.CENTER);
        a.add(cell, label, 4);
        cell.setFocusable(true);
        cell.setOnClickListener(v -> { if (active()) click.run(); });
        float scale = Math.max(1f, a.getResources().getConfiguration().fontScale);
        row.addView(cell, new LinearLayout.LayoutParams(a.dp(Math.round(56 * scale)), -2, 1));
    }

    EditText search(String hint, String value, int limit, Consumer<String> submit) {
        EditText input = a.editText();
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT);
        input.setTextSize(16);
        input.setMinHeight(a.dp(50));
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(limit)});
        input.setHint(hint);
        input.setText(value);
        input.setTextColor(a.getColor(R.color.erp_text));
        input.setHintTextColor(a.getColor(R.color.erp_text_secondary));
        input.setPadding(a.dp(12), a.dp(6), a.dp(8), a.dp(6));
        input.setBackground(a.ui.surface(Color.WHITE, a.getColor(R.color.erp_border), false));
        input.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        row.addView(input, new LinearLayout.LayoutParams(0, -2, 1));
        Runnable go = () -> { if (active()) submit.accept(a.value(input)); };
        input.setOnEditorActionListener((v, id, event) -> {
            if (id != EditorInfo.IME_ACTION_SEARCH) return false;
            go.run();
            return true;
        });
        button("search", "Search", go);
        return input;
    }

    static final class Menu {
        private final ArrayList<String> labels = new ArrayList<>();
        private final ArrayList<Runnable> actions = new ArrayList<>();

        void add(String title, Runnable action) {
            labels.add(title);
            actions.add(action);
        }

        boolean empty() { return actions.isEmpty(); }

        void open(LauncherActivity a, String title) {
            DmsWorkspace.Ticket visit = a.dms.current;
            if (empty() || visit == null || !visit.visible()) return;
            a.dialogBuilder().setTitle(title).setItems(labels.toArray(new String[0]), (d, index) -> {
                if (visit.visible() && !a.busy) actions.get(index).run();
            }).setNegativeButton("Cancel", null).show();
        }
    }
}
