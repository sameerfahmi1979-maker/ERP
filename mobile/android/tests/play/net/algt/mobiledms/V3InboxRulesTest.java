package net.algt.mobiledms;

import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;
import static net.algt.mobiledms.V3InboxRules.Group.*;
import static org.junit.Assert.*;

public final class V3InboxRulesTest {
    @Test public void filtersPreserveErpOrderAndSupportNewWorkKinds() {
        V3InboxRules<String> rows = new V3InboxRules<>();
        rows.add("job/42", "work", "Maintenance");
        rows.add("approval/1", "approval", "Leave");
        rows.add("training/2", "work", "Future module");
        rows.add("renewal/3", "request", "Renewal");
        rows.add("job/42", "work", "Maintenance");
        assertEquals(Arrays.asList("Maintenance", "Future module"), rows.items(WORK));
        assertEquals(Collections.singletonList("Leave"), rows.items(APPROVAL));
        assertEquals(Collections.singletonList("Renewal"), rows.items(REQUEST));
        assertFalse(rows.partial());
        assertEquals(WORK, rows.initial(null));
    }

    @Test public void openFirstPopulatedFilterButPreserveExplicitSelectionAfterDecision() {
        V3InboxRules<String> rows = new V3InboxRules<>();
        assertEquals(WORK, rows.initial(null));
        rows.add("mine/2", "request", "My time");
        assertEquals(REQUEST, rows.initial(null));
        assertEquals(APPROVAL, rows.initial(APPROVAL));
        rows.add("approval/1", "approval", "Document");
        assertEquals(APPROVAL, rows.initial(null));
    }

    @Test public void ambiguousTaskCannotAppearInEitherQueueOrResolveOnRefresh() {
        V3InboxRules<String> rows = new V3InboxRules<>();
        rows.add("a", "approval", "Review");
        rows.add("a", "approval", "Approve");
        rows.add("a", "approval", "Review");
        rows.add("b", "request", "Search");
        rows.add("b", "work", "Search");
        assertTrue(rows.partial());
        assertNull(rows.find("a"));
        assertNull(rows.find("b"));
        assertTrue(rows.items(APPROVAL).isEmpty());
        assertTrue(rows.items(WORK).isEmpty());
        assertTrue(rows.items(REQUEST).isEmpty());
    }

    @Test public void badRowsAndUnavailableSourcesMustNotProduceFalseEmptyStates() {
        V3InboxRules<String> rows = new V3InboxRules<>();
        rows.add("", "work", "Missing id");
        rows.add("work/2", "unknown", "No group");
        rows.add("work/3", "work", null);
        rows.add("work/4", "work", "Authorized job");
        assertTrue(rows.partial());
        assertEquals(Collections.singletonList("Authorized job"), rows.items(WORK));
        V3InboxRules<String> empty = new V3InboxRules<>();
        assertFalse(empty.partial());
        empty.incomplete();
        assertTrue(empty.partial());
    }

    @Test public void onlyExplicitCurrentApprovalsBecomeDecisions() {
        assertEquals(Collections.singletonList("review"),
            V3InboxRules.decisions("approval", "r1", Arrays.asList("review", "review")));
        assertEquals(Collections.singletonList("reject"),
            V3InboxRules.decisions("approval", "r2", Arrays.asList("reject", "unknown")));
        assertEquals(Arrays.asList("approve", "reject"),
            V3InboxRules.decisions("approval", "r3", Arrays.asList("approve", "reject")));
        assertTrue(V3InboxRules.decisions("work", "r4", Collections.singletonList("approve")).isEmpty());
        assertTrue(V3InboxRules.decisions("approval", "", Collections.singletonList("approve")).isEmpty());
        assertTrue(V3InboxRules.decisions("approval", "r5", Arrays.asList("review", "approve")).isEmpty());
        assertTrue(V3InboxRules.decisions("approval", "r6", Collections.singletonList("publish")).isEmpty());
    }

    @Test public void reasonLengthIsAppliedAfterTrimming() {
        assertFalse(V3InboxRules.validReason("  ", 1));
        assertTrue(V3InboxRules.validReason("x", 1));
        assertFalse(V3InboxRules.validReason("   x  ", 5));
        assertTrue(V3InboxRules.validReason("Wrong file", 5));
        assertFalse(V3InboxRules.validReason(new String(new char[501]).replace('\0', 'x'), 5));
    }

    @Test public void emptyFiltersNeverHideAdditionalServerPages() {
        V3InboxRules<String> rows = new V3InboxRules<>();
        assertEquals(V3InboxRules.Next.SERVER, rows.next(WORK, 2, true));
        assertEquals(V3InboxRules.Next.DONE, rows.next(WORK, 2, false));
        assertEquals(WORK.empty, rows.emptyLabel(WORK, false));
        assertFalse(WORK.empty.equals(rows.emptyLabel(WORK, true)));
        rows.add("newjob/1", "work", "Assignment 1");
        rows.add("newjob/2", "work", "Assignment 2");
        rows.add("newjob/3", "work", "Assignment 3");
        assertEquals(V3InboxRules.Next.LOCAL, rows.next(WORK, 2, true));
        assertEquals(V3InboxRules.Next.SERVER, rows.next(WORK, 3, true));
        assertEquals(V3InboxRules.Next.DONE, rows.next(WORK, 3, false));
        rows.incomplete();
        assertEquals("", rows.emptyLabel(REQUEST, false));
    }

    @Test public void oneSendPerDisplayedRevisionEvenAfterDoubleTapOrLossOfSignal() {
        V3InboxRules.Decision attempt = new V3InboxRules.Decision("approval", "opaque",
            Arrays.asList("approve", "reject"), 5);
        assertFalse(attempt.begin("review", ""));
        assertFalse(attempt.begin("reject", "  no "));
        assertTrue(attempt.begin("reject", "Outdated"));
        assertFalse(attempt.begin("reject", "Outdated"));
        assertFalse(attempt.begin("approve", ""));
        V3InboxRules.Decision first = new V3InboxRules.Decision("approval", "next",
            Collections.singletonList("review"), 0);
        assertFalse(first.begin("approve", ""));
        assertTrue(first.begin("review", ""));
        assertFalse(first.begin("review", ""));
    }
}
