package net.algt.mobiledms;

import java.io.IOException;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.concurrent.atomic.AtomicBoolean;

/** Frozen selection from the scoped renewal candidate page. No retries or additional lookups. */
final class RenewalReview {
    private final long request, original, originalVersion, replacement, replacementVersion;
    private final String digest, expiry;

    /** Reopening the task is required after a send, even if its response was lost. */
    static final class Attempt {
        interface Send<T> { T run(Object[] command) throws Exception; }
        private final AtomicBoolean started = new AtomicBoolean();

        <T> T once(RenewalReview review, Send<T> send) throws Exception {
            if (!started.compareAndSet(false, true)) {
                throw new IOException("Refresh your renewal tasks to check the previous submission.");
            }
            return send.run(review.command());
        }
    }

    private static boolean valid(long id) {
        return id > 0 && id <= 9007199254740991L;
    }

    static Object[] search(long request, String query, Long before) throws IOException {
        if (!valid(request) || query == null || query.trim().isEmpty() || query.length() > 100
                || (before != null && !valid(before))) {
            throw new IOException("Refresh the task and check your search.");
        }
        return new Object[]{"op", "renewalCandidates", "requestId", request, "query", query, "before", before};
    }

    RenewalReview(long request, long original, long candidateOriginal, long originalVersion,
                  long replacement, long replacementVersion, String digest, String expiry) throws IOException {
        if (!valid(request) || !valid(original) || original != candidateOriginal || original == replacement
                || !valid(replacement) || !valid(originalVersion) || !valid(replacementVersion)
                || digest == null || !digest.matches("[0-9a-f]{64}")) {
            throw new IOException("The renewal changed. Refresh your tasks.");
        }
        if (expiry != null) {
            try {
                if (expiry.length() != 10 || !LocalDate.parse(expiry).toString().equals(expiry)) {
                    throw new IOException("Refresh the replacement expiry date.");
                }
            } catch (DateTimeParseException invalid) {
                throw new IOException("Refresh the replacement expiry date.", invalid);
            }
        }
        this.request = request;
        this.original = original;
        this.originalVersion = originalVersion;
        this.replacement = replacement;
        this.replacementVersion = replacementVersion;
        this.digest = digest;
        this.expiry = expiry;
    }

    Object[] command() {
        // ErpApi.object maps null values to JSONObject.NULL so expiryDate stays present.
        return new Object[]{"op", "renewalComplete", "requestId", request,
            "replacementDocumentId", replacement, "replacementVersionId", replacementVersion,
            "originalDocumentId", original, "originalVersionId", originalVersion,
            "reviewDigest", digest, "expiryDate", expiry, "notes", "Completed in ALGT ERP System"};
    }

    void verify(long receiptRequest, long receiptOriginal, long receiptReplacement, String status) throws IOException {
        if (request != receiptRequest || original != receiptOriginal || replacement != receiptReplacement
                || !"renewed".equals(status)) {
            throw new IOException("The renewal was not confirmed. Refresh your tasks before trying again.");
        }
    }
}
