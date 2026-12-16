package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public final class V3FeedAccessTest {
    private int reconnects;

    @Test public void changedProfileRetiresInitialAndLaterPagesImmediately() {
        assertFalse(V3Feed.admitPage(false, null, "new", () -> reconnects++));
        assertEquals(1, reconnects);
        assertFalse(V3Feed.admitPage(false, "old", "new", () -> reconnects++));
        assertEquals(2, reconnects);
        assertFalse(V3Feed.admitPage(false, "old", "old", () -> reconnects++));
        assertEquals(3, reconnects);
    }

    @Test public void changedPageCannotMergeEvenWhenNewProfileMatches() {
        assertFalse(V3Feed.admitPage(true, "old", "new", () -> reconnects++));
        assertEquals(1, reconnects);
    }

    @Test public void matchingInitialAndLaterPagesDoNotInterruptWork() {
        assertTrue(V3Feed.admitPage(true, null, "current", () -> reconnects++));
        assertTrue(V3Feed.admitPage(true, "current", "current", () -> reconnects++));
        assertEquals(0, reconnects);
    }
}
