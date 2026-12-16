package net.algt.mobiledms;

final class NativeSessionAuthority {
    static final String UNAVAILABLE = "session_unavailable";
    static final String OUTCOME_HEADER = "X-ERP-Session-Outcome";

    private NativeSessionAuthority() {}

    static boolean retire(int status, String code) {
        return status == 401 && "session_revoked".equals(code)
            || status == 403 && "account_restricted".equals(code);
    }

    static boolean refreshAccess(int status, String code) {
        return status == 401 && !retire(status, code);
    }

    static boolean held(long epoch, boolean hasSession, long heldEpoch) {
        return epoch >= 0 && hasSession && heldEpoch == epoch;
    }
}
