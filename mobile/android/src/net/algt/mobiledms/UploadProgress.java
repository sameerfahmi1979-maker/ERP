package net.algt.mobiledms;

/** Render a scoped ERP intake. Neither the local file nor an AI suggestion proves filing. */
final class UploadProgress {
    final String message;
    final boolean saved, view, review, start, another, poll;

    private UploadProgress(String message, boolean saved, boolean view, boolean review,
                           boolean start, boolean another, boolean poll) {
        this.message = message;
        this.saved = saved;
        this.view = view;
        this.review = review;
        this.start = start;
        this.another = another;
        this.poll = poll;
    }

    static boolean canAttempt(String outcome) {
        return "ready".equals(outcome) || "not_sent".equals(outcome) || "refused".equals(outcome);
    }

    static String queueLabel(String state) {
        switch (state) {
            case "selected": return "Ready to upload";
            case "admitting": return "Transfer needs confirmation";
            case "uploaded": return "Uploaded · Check progress";
            case "saved": return "Check filing receipt";
            case "duplicate": return "Possible duplicate";
            default: return "Check upload status";
        }
    }

    static boolean processing(String state) {
        switch (state) {
            case "processing": case "ocr_queued": case "ai_queued":
            case "uploading": case "ocr_pending": case "ocr_processing": case "ocr_complete":
            case "ai_pending": case "ai_processing": case "queued": case "already_processing": case "unconfirmed":
                return true;
            default: return false;
        }
    }

    static UploadProgress from(String status, long documentId, boolean confirmed, boolean duplicate,
                               boolean canStart, boolean canReview, boolean canPreview, boolean canOpen, String attempt) {
        if ("approved".equals(status) && documentId > 0 && confirmed) {
            return new UploadProgress("Document saved successfully", true, canOpen, false, false, true, false);
        }
        if ("approved".equals(status) || documentId != 0) {
            return waiting("Checking the filing receipt…", false);
        }
        if (duplicate) return exception("Possible duplicate. Check the existing file in the ERP Inbox.", canPreview);
        switch (status) {
            case "uploaded":
                if (!canAttempt(attempt)) return waiting("AI start is unconfirmed. Check this upload before trying again.", canPreview);
                if (!canStart) return waiting("Uploaded. Waiting for ERP processing.", canPreview);
                return new UploadProgress("Uploaded. Ready for analysis.", false, canPreview, false, true, true, false);
            case "uploading": return waiting("Verifying the file…", false);
            case "ocr_queued": case "ocr_pending": case "ocr_processing": return waiting("Reading the document…", canPreview);
            case "unconfirmed": return waiting("Checking the original AI request…", false);
            case "ai_complete": case "review_pending": case "review_in_progress":
                boolean mayReview = canReview && canPreview;
                String message = mayReview ? "Analysis complete. Check the details before saving."
                    : "Analysis complete. Waiting for an ERP reviewer.";
                return new UploadProgress(message, false, canPreview, mayReview, false, true, false);
            case "failed": return exception("Analysis failed. The original upload is in your ERP Inbox.", canPreview);
            case "rejected": return exception("This upload was rejected. Check the reason in ERP.", false);
            case "cancelled": case "expired": case "discarded":
                return exception("This upload is closed. You can start another upload.", false);
            default:
                return processing(status) ? waiting("Analysing the document…", canPreview)
                    : exception("The filing status is unavailable. Refresh this upload.", false);
        }
    }

    private static UploadProgress waiting(String message, boolean view) {
        return new UploadProgress(message, false, view, false, false, true, true);
    }

    private static UploadProgress exception(String message, boolean view) {
        return new UploadProgress(message, false, view, false, false, true, false);
    }
}
