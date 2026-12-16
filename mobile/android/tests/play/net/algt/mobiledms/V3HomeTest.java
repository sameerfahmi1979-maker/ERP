package net.algt.mobiledms;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;
import static org.junit.Assert.*;

public final class V3HomeTest {
    @Test public void uploadOnlyShowsSavedWhenTheDocumentIsConfirmed() {
        assertFalse(V3Home.Rules.saved("processed", 91));
        assertFalse(V3Home.Rules.saved("Saved", 0));
        assertFalse(V3Home.Rules.saved("filed", -1));
        assertTrue(V3Home.Rules.saved("saved", 91));
        assertTrue(V3Home.Rules.saved("Filed", 91));
    }

    @Test public void deadlinesUseTheBusinessDateAndPreserveSpecificTimes() {
        java.time.LocalDate today = java.time.LocalDate.of(2026, 12, 31);
        assertEquals("Due in 7 days", V3Home.Rules.deadline("2027-01-07", today));
        assertEquals("Due tomorrow", V3Home.Rules.deadline("2027-01-01", today));
        assertEquals("Due today", V3Home.Rules.deadline("2026-12-31", today));
        assertEquals("Due 2026-12-30", V3Home.Rules.deadline("2026-12-30", today));
        assertEquals("Due 14:00", V3Home.Rules.deadline("14:00", today));
    }

    @Test public void suggestionsCannotExpandTheCurrentUsersAccess() {
        assertEquals(Arrays.asList("attendance", "inbox"), V3Home.Rules.shortcuts(
            Arrays.asList("inbox", "radio", "unknown", "inbox", "attendance", "upload"),
            false, true, true, false));
    }

    @Test public void emptyAuthorizedListIsDifferentFromAnOlderServer() {
        assertEquals(Collections.emptyList(), V3Home.Rules.shortcuts(
            Collections.emptyList(), true, true, true, true));
        assertEquals(Arrays.asList("upload", "radio"), V3Home.Rules.shortcuts(
            null, true, false, false, true));
        assertTrue(V3Home.Rules.shortcuts(null, false, false, false, false).isEmpty());
    }

    @Test public void smallScreensAndLargeTextReflowInsteadOfClipping() {
        assertEquals(4, V3Home.Rules.columns(4, 360, 80));
        assertEquals(2, V3Home.Rules.columns(4, 300, 80));
        assertEquals(2, V3Home.Rules.columns(4, 360, 125));
        assertEquals(1, V3Home.Rules.columns(2, 270, 160));
        assertEquals(3, V3Home.Rules.columns(3, 300, 80));
    }

    @Test public void stableRecordReferencesPreventRepeatedCards() {
        Set<String> ids = new HashSet<>();
        assertFalse(V3Home.Rules.accept(ids, "", "Wrong"));
        assertFalse(V3Home.Rules.accept(ids, "job/42", ""));
        assertTrue(V3Home.Rules.accept(ids, "job/42", "Job 42"));
        assertFalse(V3Home.Rules.accept(ids, "job/42", "Job 42 updated"));
        assertTrue(V3Home.Rules.accept(ids, "leave/42", "Leave request"));
    }

    @Test public void missingOrPartialFeedsCannotShowFalseEmptyStates() {
        assertEquals("Some work could not be loaded.", V3Home.Rules.empty(true, true));
        assertEquals("Recent activity may be incomplete.", V3Home.Rules.empty(false, true));
        assertEquals("Nothing needs your attention.", V3Home.Rules.empty(true, false));
        assertEquals("No recent activity.", V3Home.Rules.empty(false, false));
    }
}
