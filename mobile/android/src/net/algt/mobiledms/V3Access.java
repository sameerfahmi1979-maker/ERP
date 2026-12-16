package net.algt.mobiledms;

/** UI cache invalidation only. ERP continues to authorize every read and decision. */
final class V3Access {
    static final long FOREGROUND_INTERVAL = 120_000;
    private boolean checking, pending;

    // Only the activity's main thread owns the queue. A return from the background
    // while a stale request is winding down must trigger a fresh check.
    boolean begin() {
        if (checking) { pending = true; return false; }
        checking = true;
        return true;
    }

    boolean finish() {
        boolean again = pending;
        pending = checking = false;
        return again;
    }

    static boolean valid(String revision) {
        return revision != null && revision.matches("[0-9a-f]{64}");
    }

    static boolean compatible(String profile, String feed) {
        return profile == null && feed == null || valid(feed) && feed.equals(profile);
    }

    static boolean changed(String previous, String next, String oldGrants, String newGrants) {
        if (previous.isEmpty() && next.isEmpty()) return !oldGrants.equals(newGrants);
        return !valid(next) || !next.equals(previous) || !oldGrants.equals(newGrants);
    }
}
