package net.algt.mobiledms;

import static net.algt.mobiledms.MobileRoute.Destination.*;
import static net.algt.mobiledms.MobileRoute.Id.*;
import static org.junit.Assert.*;
import org.junit.Test;

public final class V3NavigationTest {
    private final MobileRoute routes = new MobileRoute();
    private final Object api = new Object();
    private final MobileRoute.Scope signedIn = new MobileRoute.Scope(api, "user", 1, 0);

    @Test public void fiveStableTabsWithInboxInsideHome() {
        assertArrayEquals(new MobileRoute.Destination[]{HOME, DOCUMENTS, HR, CHAT, MORE}, MobileRoute.tabs());
        assertEquals(HOME, routes.enter(INBOX_HOME, signedIn, null).selectedTab());
        assertEquals(INBOX, routes.enter(TASK, signedIn, null).destination);
        assertEquals(HOME, routes.current().selectedTab());
        assertEquals(CHAT, routes.enter(CHAT_HOME, signedIn, null).selectedTab());
        assertEquals(CHAT, routes.enter(CHAT_CONVERSATION, signedIn, null).selectedTab());
        assertEquals(CHAT, routes.enter(NOTIFICATION_CENTER, signedIn, null).selectedTab());
        assertEquals(MORE, routes.enter(MORE_HOME, signedIn, null).selectedTab());
        assertNull(routes.enter(LOCKED, signedIn, null).selectedTab());
    }

    @Test public void conversationFromEmployeeReturnsToTheEmployeeOnlyInOriginalSession() {
        routes.enter(HR_RECORD, signedIn, null);
        MobileRoute.Visit thread = routes.enter(CHAT_CONVERSATION, signedIn,
                () -> routes.enter(HR_RECORD, signedIn, null));
        assertEquals(HR, thread.selectedTab());
        assertFalse(routes.back(thread, new MobileRoute.Scope(api, "user", 2, 0)));
        assertFalse(routes.back(thread, new MobileRoute.Scope(api, "other", 1, 0)));
        assertTrue(routes.back(thread, signedIn));
        assertEquals(HR_RECORD, routes.current().id);
        assertFalse(routes.back(thread, signedIn));
    }

    @Test public void radioAndNotificationEntryDoNotReuseAnotherSessionsNavigation() {
        routes.enter(CHAT_HOME, signedIn, null);
        MobileRoute.Scope fresh = new MobileRoute.Scope(api, "user", 2, 0);
        assertEquals(HOME, routes.enter(PTT_CHANNEL, fresh, null).selectedTab());
        assertEquals(HOME, routes.enter(NOTIFICATION_CENTER, fresh, null).selectedTab());
        assertEquals(DOCUMENTS, routes.enter(INCOMING_LINK, fresh, null).selectedTab());
    }
}
