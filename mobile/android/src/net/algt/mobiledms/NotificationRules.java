package net.algt.mobiledms;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

/** Navigation references are deliberately independent of any file path, label or notification body. */
final class NotificationRules {
    /** All calls use the same lock as the persisted device binding. */
    static final class RegistrationGate {
        static final class Attempt {
            private boolean cancelled;
        }

        private Attempt pending;
        private long tokenRevision;

        Attempt begin() {
            if (pending != null) return null;
            pending = new Attempt();
            return pending;
        }

        boolean current(Attempt attempt) {
            return attempt != null && pending == attempt && !attempt.cancelled;
        }

        void cancel() {
            if (pending != null) pending.cancelled = true;
        }

        void finish(Attempt attempt) {
            if (pending == attempt) pending = null;
        }

        void tokenRotated() { tokenRevision++; }
        long tokenRevision() { return tokenRevision; }
    }

    static boolean uuid(String value) {
        if (value == null || value.length()!=36) return false;
        try { return UUID.fromString(value).toString().equals(value); }
        catch (IllegalArgumentException invalid) { return false; }
    }
    static boolean chat(String category) { return "direct".equals(category) || "groups".equals(category) || "mentions".equals(category); }
    static boolean deliveryCurrent(long sent, int ttlSeconds, long now) {
        return sent <= 0 || ttlSeconds <= 0 || now - sent < ttlSeconds * 1000L;
    }
    static boolean canPreview(boolean deviceUnlocked, boolean appUnlocked, boolean allowed,
                              boolean sameBinding, boolean activeSession) {
        return deviceUnlocked && appUnlocked && allowed && sameBinding && activeSession;
    }
    static String fallbackTitle(String category) {
        if (chat(category)) return "New message";
        if ("sos".equals(category)) return "SOS alert";
        if ("ptt".equals(category)) return "Radio transmission";
        if ("intake".equals(category)) return "Document update";
        if ("timesheet".equals(category)) return "Timesheet update";
        if ("leaveStart".equals(category)) return "Leave reminder";
        return "ALGT ERP";
    }
    private static String clip(String plain, int limit) {
        int end=Math.min(plain.length(),limit);
        if (end>0 && Character.isHighSurrogate(plain.charAt(end-1))) --end;
        return plain.substring(0,end);
    }
    static String ref(String account,String id,String action) {
        return UUID.nameUUIDFromBytes((account+"|"+id+"|"+action).getBytes(StandardCharsets.UTF_8)).toString();
    }
    static String safePreview(String text) {
        if(text==null)return "";
        String plain=text.replaceAll("[\\p{Cntrl}\\p{Cf}]"," ").trim();
        return clip(plain,120);
    }
    static String safeLabel(String label) {
        if (label==null) return "";
        String plain=label.replaceAll("[\\p{Cntrl}\\p{Cf}]","").trim();
        return clip(plain,100);
    }
}

