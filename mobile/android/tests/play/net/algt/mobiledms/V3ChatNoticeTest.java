package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public final class V3ChatNoticeTest {
    private final MobileCommunications.ChatNotice notice = new MobileCommunications.ChatNotice();
    private boolean visible = true;
    private boolean allowed;
    private int opens;

    @Test public void notificationWinsRaceAndOpensOnceAfterAccessIsGranted() {
        notice.open(() -> true, () -> visible, () -> {
            assertTrue(allowed);
            opens++;
        });
        assertEquals(0, opens);
        allowed = true;
        notice.resolved();
        notice.resolved();
        assertEquals(1, opens);
    }

    @Test public void profileWinsRaceOrDeniesAccessWithoutWaitingForever() {
        notice.open(null, () -> visible, () -> opens++);
        assertEquals(1, opens);
        notice.open(() -> true, () -> visible, () -> {
            assertFalse(allowed);
            opens++;
        });
        notice.resolved();
        assertEquals(2, opens);
    }

    @Test public void leavingLockingOrSwitchingAccountCancelsTheDeferredOpen() {
        notice.open(() -> true, () -> visible, () -> opens++);
        visible = false;
        notice.resolved();
        visible = true;
        notice.open(() -> true, () -> visible, () -> opens++);
        notice.clear();
        notice.resolved();
        assertEquals(0, opens);
    }
}
