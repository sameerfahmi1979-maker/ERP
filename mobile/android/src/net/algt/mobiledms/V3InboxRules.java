package net.algt.mobiledms;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** One authorized response, preserving ERP order. Never shared across visits or accounts. */
final class V3InboxRules<T> {
    enum Next { LOCAL, SERVER, DONE }

    enum Group {
        WORK("work", "My work", "No work assigned to you."),
        APPROVAL("approval", "Approvals", "No decisions waiting for you."),
        REQUEST("request", "My requests", "No requests to show.");

        final String key, label, empty;
        Group(String key, String label, String empty) {
            this.key = key;
            this.label = label;
            this.empty = empty;
        }

        static Group parse(String key) {
            for (Group candidate : values()) if (candidate.key.equals(key)) return candidate;
            return null;
        }
    }

    private static final class Entry<T> {
        final Group group;
        final T row;
        Entry(Group group, T row) { this.group = group; this.row = row; }
    }

    private final Map<String, Entry<T>> rows = new LinkedHashMap<>();
    private final Set<String> conflicts = new HashSet<>();
    private boolean partial;

    void incomplete() { partial = true; }
    boolean partial() { return partial; }

    void add(String id, String group, T row) {
        Group owner = Group.parse(group);
        if (id == null || id.trim().isEmpty() || owner == null || row == null) {
            incomplete();
            return;
        }
        if (conflicts.contains(id)) return;
        Entry<T> previous = rows.get(id);
        if (previous == null) rows.put(id, new Entry<>(owner, row));
        // Two revisions of the same decision in one response need a fresh read.
        else if (previous.group != owner || !previous.row.toString().equals(row.toString())) {
            rows.remove(id);
            conflicts.add(id);
            incomplete();
        }
    }

    T find(String id) {
        Entry<T> entry = rows.get(id);
        return entry == null ? null : entry.row;
    }

    List<T> items(Group group) {
        List<T> result = new ArrayList<>();
        for (Entry<T> entry : rows.values()) if (entry.group == group) result.add(entry.row);
        return result;
    }

    int count(Group group) {
        int result = 0;
        for (Entry<T> entry : rows.values()) if (entry.group == group) result++;
        return result;
    }

    Next next(Group group, int shown, boolean more) {
        return shown < count(group) ? Next.LOCAL : more ? Next.SERVER : Next.DONE;
    }

    String emptyLabel(Group group, boolean more) {
        if (partial) return "";
        return more ? "Load more to check the next page." : group.empty;
    }

    Group initial(Group selected) {
        if (selected != null) return selected;
        for (Group group : Group.values()) {
            for (Entry<T> entry : rows.values()) if (entry.group == group) return group;
        }
        return Group.WORK;
    }

    static List<String> decisions(String group, String revision, List<String> actions) {
        if (!Group.APPROVAL.key.equals(group) || revision == null || revision.trim().isEmpty())
            return Collections.emptyList();
        if (actions.contains("review")) {
            if (actions.contains("approve") || actions.contains("reject")) return Collections.emptyList();
            return Collections.singletonList("review");
        }
        List<String> result = new ArrayList<>();
        if (actions.contains("approve")) result.add("approve");
        if (actions.contains("reject")) result.add("reject");
        return result;
    }

    static boolean validReason(String reason, int minimum) {
        int length = reason.trim().length();
        return length >= Math.max(1, minimum) && length <= 500;
    }

    /** One main-thread decision per detail view. An uncertain result requires a new read. */
    static final class Decision {
        final List<String> available;
        final int minimum;
        private boolean sent;

        Decision(String group, String revision, List<String> actions, int minimum) {
            available = Collections.unmodifiableList(decisions(group, revision, actions));
            this.minimum = Math.max(1, minimum);
        }

        boolean sent() { return sent; }

        boolean begin(String action, String reason) {
            if (sent || !available.contains(action)) return false;
            if ("reject".equals(action) && !validReason(reason, minimum)) return false;
            sent = true;
            return true;
        }
    }
}
