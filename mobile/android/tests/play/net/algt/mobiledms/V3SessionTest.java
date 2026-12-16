package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public class V3SessionTest {
    private static final String A = "3bc065266d7380f691eaee415545bb27aebaae564bf7917194740bd1661996e7";
    private static final String B = "4bc065266d7380f691eaee415545bb27aebaae564bf7917194740bd1661996e7";

    @Test public void rotationAndChecksDoNotResetInactivity() {
        InactivityLease lease = new InactivityLease();
        assertTrue(lease.confirmed(true, 7, 100));
        assertEquals(570000, lease.remaining(7, 30100));
        assertEquals(1, lease.remaining(7, 600099));
        assertEquals(0, lease.interact(7, 600100));
    }

    @Test public void activityRenewsOnlyTheSameUnlockedAccount() {
        InactivityLease lease = new InactivityLease();
        assertTrue(lease.confirmed(true, 7, 100));
        assertEquals(600000, lease.interact(7, 300100));
        assertEquals(300000, lease.remaining(7, 600100));
        assertEquals(0, lease.remaining(8, 600101));
        assertEquals(0, lease.interact(7, 600102));
        assertEquals(0, new InactivityLease().remaining(7, 600103));
    }

    @Test public void roleBranchOrEmployeeLinkChangesInvalidateTheScreen() {
        assertTrue(V3Access.changed(A, B, "same", "same"));
        assertFalse(V3Access.changed(A, A, "same", "same"));
        assertTrue(V3Access.changed(A, "", "same", "same"));
        assertTrue(V3Access.changed("", B, "same", "same"));
        assertTrue(V3Access.changed("", "", "all", "read only"));
        assertFalse(V3Access.changed("", "", "all", "all"));
    }

    @Test public void unsupportedRevisionNeverSilentlyReplacesPermissions() {
        assertTrue(V3Access.valid(A));
        assertFalse(V3Access.valid("rev17"));
        assertFalse(V3Access.valid(null));
        assertFalse(V3Access.valid("z" + A.substring(1)));
        assertTrue(V3Access.changed("bad", "bad", "same", "same"));
    }

    @Test public void coalesceConcurrentProbesWithoutMissingAnAccessChange() {
        V3Access checks = new V3Access();
        assertTrue(checks.begin());
        assertFalse(checks.begin());
        assertFalse(checks.begin());
        assertTrue(checks.finish());
        assertTrue(checks.begin());
        assertFalse(checks.finish());
    }

    @Test public void aVersionedProfileNeverAdmitsAnOlderUnversionedFeed() {
        assertTrue(V3Access.compatible(null, null));
        assertTrue(V3Access.compatible(A, A));
        assertFalse(V3Access.compatible(A, null));
        assertFalse(V3Access.compatible(null, A));
        assertFalse(V3Access.compatible(B, A));
        assertFalse(V3Access.compatible("", ""));
        assertFalse(V3Access.compatible("bad", "bad"));
    }
}
