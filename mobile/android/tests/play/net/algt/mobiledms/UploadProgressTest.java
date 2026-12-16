package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public class UploadProgressTest {
    private static UploadProgress state(String status, long document, boolean confirmed) {
        return UploadProgress.from(status, document, confirmed, false, true, true, true, true, "ready");
    }

    @Test public void requiresBothFiledConfirmationAndMatchingId() {
        assertFalse(state("approved", 0, true).saved);
        assertFalse(state("approved", 9, false).saved);
        assertFalse(state("review_pending", 9, true).saved);
        assertFalse(state("ai_complete", 0, false).saved);
        UploadProgress filed = state("approved", 9, true);
        assertTrue(filed.saved && filed.view && filed.another);
        assertFalse(filed.poll || filed.start || filed.review);
    }

    @Test public void cannotLeakInaccessibleDocumentsOrInheritReview() {
        UploadProgress filed = UploadProgress.from("approved", 9, true, false, false, true, true, false, "ready");
        assertTrue(filed.saved && filed.another);
        assertFalse(filed.view);
        UploadProgress held = UploadProgress.from("review_pending", 0, false, false, false, true, false, false, "ready");
        assertFalse(held.review || held.view);
        assertTrue(held.another);
        assertTrue(held.message.contains("reviewer"));
        assertTrue(state("review_pending", 0, false).review);
        assertFalse(state("review_pending", 9, false).review);
    }

    @Test public void transferAndAnalysisNeverDisplaySaved() {
        for (String s : new String[]{"uploading","ocr_queued","ocr_processing","ai_pending","ai_queued","ai_processing","queued","processing","unconfirmed"}) {
            UploadProgress p = state(s, 0, false);
            assertTrue(p.poll);
            assertFalse(p.review || p.start || p.saved);
        }
        for (String s : new String[]{"failed","expired","cancelled","rejected","discarded","unrecognized"}) {
            UploadProgress p = state(s, 0, false);
            assertFalse(p.poll || p.start || p.review || p.saved);
            assertFalse(p.message.isEmpty());
        }
    }

    @Test public void localQueueNeverImpliesAnUnverifiedSave() {
        for (String s : new String[]{"selected","admitting","uploaded","saved","unknown"}) {
            assertFalse(UploadProgress.queueLabel(s).toLowerCase().contains("saved"));
        }
        assertTrue(UploadProgress.queueLabel("duplicate").toLowerCase().contains("duplicate"));
    }

    @Test public void duplicateBlocksAnalysisAndReview() {
        for (String s : new String[]{"uploaded","review_pending","ai_processing"}) {
            UploadProgress p = UploadProgress.from(s,0,false,true,true,true,true,true,"ready");
            assertFalse(p.start || p.review || p.saved || p.poll);
            assertTrue(p.message.contains("duplicate"));
        }
    }

    @Test public void unknownAttemptSurvivesRefreshAndCannotBeResent() {
        for (String outcome : new String[]{"accepted", "unknown","invalid"}) {
            UploadProgress p = UploadProgress.from("uploaded",0,false,false,true,false,true,true,outcome);
            assertFalse(p.start || p.review || p.saved);
        }
        for (String outcome : new String[]{"ready", "not_sent", "refused"}) {
            assertTrue(UploadProgress.from("uploaded",0,false,false,true,false,true,true,outcome).start);
        }
        UploadProgress worker = UploadProgress.from("uploaded",0,false,false,false,false,true,true,"ready");
        assertFalse(worker.start);
        assertTrue(worker.poll);
    }
}
