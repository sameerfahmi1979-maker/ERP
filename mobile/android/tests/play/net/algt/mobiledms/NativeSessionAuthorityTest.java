package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public class NativeSessionAuthorityTest {
    @Test public void transientAndUnstructuredRefreshFailuresPreserveTheLogin() {
        assertFalse(NativeSessionAuthority.retire(503, "session_unavailable"));
        assertFalse(NativeSessionAuthority.retire(401, ""));
        assertFalse(NativeSessionAuthority.retire(403, "permission_denied"));
        assertFalse(NativeSessionAuthority.retire(502, "session_revoked"));
        assertFalse(NativeSessionAuthority.retire(200, "session_revoked"));
    }

    @Test public void onlyConfirmedSessionAndAccountOutcomesRetire() {
        assertTrue(NativeSessionAuthority.retire(401, "session_revoked"));
        assertTrue(NativeSessionAuthority.retire(403, "account_restricted"));
        assertFalse(NativeSessionAuthority.refreshAccess(401, "session_revoked"));
        assertTrue(NativeSessionAuthority.refreshAccess(401, "authentication_required"));
        assertTrue(NativeSessionAuthority.refreshAccess(401, ""));
    }

    @Test public void aDelayedFailureCannotClearRotatedTokensOrANewerSignIn() {
        String actor = "07000000-0000-4000-8000-000000000007";
        ErpApi.SessionFence fence = new ErpApi.SessionFence(7, actor);
        assertTrue(fence.observe(7, actor, true));
        assertFalse(fence.mayClear(7, "old", "rotated"));
        assertTrue(fence.mayClear(7, "rotated", "rotated"));
        assertFalse(fence.observe(8, actor, true));
        assertFalse(fence.mayClear(8, "new-sign-in", "new-sign-in"));
    }

    @Test public void transientVerificationHoldStaysWithinTheSameLoginEpoch() {
        assertTrue(NativeSessionAuthority.held(7, true, 7));
        assertFalse(NativeSessionAuthority.held(8, true, 7));
        assertFalse(NativeSessionAuthority.held(7, false, 7));
        assertFalse(NativeSessionAuthority.held(-1, true, -1));
    }
}
