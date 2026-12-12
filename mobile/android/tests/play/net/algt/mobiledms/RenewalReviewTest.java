package net.algt.mobiledms;

import java.io.IOException;
import org.junit.Test;
import static org.junit.Assert.*;

public final class RenewalReviewTest {
    private static final String DIGEST = new String(new char[64]).replace((char) 0, 'd');

    private RenewalReview selection(String expiry) throws IOException {
        return new RenewalReview(8, 20, 20, 41, 24, 45, DIGEST, expiry);
    }

    @Test public void firstPageAndCursor() throws Exception {
        assertArrayEquals(new Object[]{"op", "renewalCandidates", "requestId", 8L, "query", "permit",
            "before", null}, RenewalReview.search(8, "permit", null));
        assertEquals(24L, RenewalReview.search(8, "permit", 24L)[7]);
        assertThrows(IOException.class, () -> RenewalReview.search(8, "permit", 0L));
        assertThrows(IOException.class, () -> RenewalReview.search(8, " ", null));
        assertThrows(IOException.class, () -> RenewalReview.search(8, new String(new char[101]).replace((char) 0, 'x'), null));
    }

    @Test public void explicitNullExpiryAndAllBindings() throws Exception {
        assertArrayEquals(new Object[]{"op", "renewalComplete", "requestId", 8L, "replacementDocumentId", 24L,
            "replacementVersionId", 45L, "originalDocumentId", 20L, "originalVersionId", 41L,
            "reviewDigest", DIGEST, "expiryDate", null, "notes", "Completed in ALGT ERP System"}, selection(null).command());
    }

    @Test public void datedSelectionCannotBeMutated() throws Exception {
        RenewalReview selected = selection("2027-01-07");
        selected.command()[15] = null;
        assertEquals("2027-01-07", selected.command()[15]);
        assertThrows(IOException.class, () -> selection("2027-02-29"));
    }

    @Test public void rejectsWrongOriginalAndSelfReplacement() {
        assertThrows(IOException.class, () -> new RenewalReview(8, 20, 21, 41, 24, 45, DIGEST, null));
        assertThrows(IOException.class, () -> new RenewalReview(8, 20, 20, 41, 20, 45, DIGEST, null));
    }

    @Test public void rejectsBadVersionAndDigest() {
        assertThrows(IOException.class, () -> new RenewalReview(8, 20, 20, 0, 24, 45, DIGEST, null));
        assertThrows(IOException.class, () -> new RenewalReview(8, 20, 20, 41, 24, 0, DIGEST, null));
        assertThrows(IOException.class, () -> new RenewalReview(8, 20, 20, 41, 24, 45, "missing", null));
    }

    @Test public void confirmedReceiptMustMatch() throws Exception {
        RenewalReview selected = selection(null);
        selected.verify(8, 20, 24, "renewed");
        assertThrows(IOException.class, () -> selected.verify(9, 20, 24, "renewed"));
        assertThrows(IOException.class, () -> selected.verify(8, 21, 24, "renewed"));
        assertThrows(IOException.class, () -> selected.verify(8, 20, 25, "renewed"));
        assertThrows(IOException.class, () -> selected.verify(8, 20, 24, "pending"));
    }

    @Test public void interruptedSendBlocksAllChoicesUntilTaskRefresh() throws Exception {
        RenewalReview.Attempt attempt = new RenewalReview.Attempt();
        RenewalReview first = selection(null);
        RenewalReview other = new RenewalReview(8, 20, 20, 41, 25, 46, DIGEST, null);
        int[] calls = {0};
        assertThrows(java.net.SocketTimeoutException.class, () -> attempt.once(first, command -> {
            calls[0]++;
            assertArrayEquals(first.command(), command);
            throw new java.net.SocketTimeoutException();
        }));
        assertThrows(IOException.class, () -> attempt.once(first, command -> ++calls[0]));
        assertThrows(IOException.class, () -> attempt.once(other, command -> ++calls[0]));
        assertEquals(1, calls[0]);
        assertArrayEquals(other.command(), new RenewalReview.Attempt().once(other, command -> command));
    }

    @Test public void staleReceiptCannotTriggerRepeatSubmission() throws Exception {
        RenewalReview.Attempt attempt = new RenewalReview.Attempt();
        RenewalReview selected = selection("2027-01-07");
        attempt.once(selected, command -> command);
        assertThrows(IOException.class, () -> selected.verify(8, 20, 25, "renewed"));
        assertThrows(IOException.class, () -> attempt.once(selected, command -> {
            fail("Duplicate request dispatched");
            return null;
        }));
    }
}
