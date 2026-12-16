package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

/** Records from the work queue, approval authority and notification resolver. */
public final class V3ErpRouteTest {
    private static final String UUID = "0f1bd1f7-6a3e-4e9d-a55e-cb234838e32f";

    @Test public void opensExactCurrentRecordIncludingScopeAndSection() {
        String[] routes = {
            "/modules/fleet/51", "/modules/fleet/3?custodyBefore=9", "/modules/fleet/3?loan=8#custody",
            "/modules/fleet/operations/9", "/modules/fleet/operations/6?review=handover.1.2#fleet-review",
            "/modules/fleet/allowances?order=1#trip-leg-7", "/modules/fleet/time?order=4&before=3",
            "/modules/workshop?asset=8", "/modules/workshop?asset=8&before=1#workshop-job-8",
            "/admin/hr/actions/pro?record=8",
            "/admin/hr/operations/recoveries?branch=44&month=2026-12&case=4",
            "/admin/hr/payroll/approvals?scope=1.14&month=2026-09&review=" + UUID,
            "/admin/hr/payroll/settlement?scope=2.14&month=2026-10&review=" + UUID + "&employee=3&after=5",
            "/admin/hr/payroll/runs?scope=17.144&month=2026-11&version=" + UUID,
            "/admin/hr/actions/final-settlement?scope=5.35&eos=6",
            "/admin/users#access-review-" + UUID, "/admin/hr/employees/record/4?section=time",
            "/admin/hr/employees/record/92?task=leave&task_id=7",
            "/admin/hr/recruitment/candidates/record/4?task=interview&task_id=31",
            "/admin/reports/templates/governance?template_id=987",
            "/dms/review-queue?item_id=23", "/dms/documents/record/93"
        };
        for (String path : routes) assertEquals(path, "https://erp.algt.net" + path, V3ErpRoute.url(path));
    }

    @Test public void futureModuleUsesSameTypedRecordShape() {
        for (String key : new String[]{"123", UUID}) {
            String path = "/modules/inspections/record/" + key;
            assertEquals("https://erp.algt.net" + path, V3ErpRoute.url(path));
        }
    }

    @Test public void refusesUnverifiedNavigationAndAmbiguousRoutes() {
        String[] rejected = {
            null, "", "/", " ", "https://erp.algt.net/modules/fleet/2", "//erp.algt.net/modules/fleet/2",
            "//outside.invalid", "intent://modules/fleet/2", "/modules/fleet/1#//outside.invalid",
            "/modules/fleet/1?returnTo=login", "/modules/fleet/1?loan=2&loan=3#custody",
            "/modules/workshop?asset=2&before=3&jump=javascript:foo",
            "/modules/fleet/1/../2", "/modules/fleet/%252f", "/modules/fleet/1\\..\\redirect",
            "/modules/fleet/1\n", "/modules/fleet/1\r\n", "/modules/fleet/1\u200F",
            "/admin/users", "/dashboard", "/api/mobile/dms/shared#token",
            "/modules/fleet/0", "/modules/fleet/-9", "/modules/fleet/01", "/modules/fleet/9007199254740992",
            "/admin/hr/payroll/approvals?scope=1.0&month=2026-13&review=" + UUID,
            "/admin/hr/employees/record/1?task=delete&task_id=2",
            "/modules/new/record/1?redirect=/login", "/modules/new/record/delete",
            "/modules/..%2fadmin/record/42", "/modules/new/record/9#command",
            "/dms/documents/record/1?token=secret"
        };
        for (String path : rejected) assertNull(path, V3ErpRoute.url(path));
    }

    @Test public void documentsUseNativeIdAndNeverExtractAnIdFromOtherPaths() {
        assertEquals(43L, V3ErpRoute.document("/dms/documents/record/43"));
        assertEquals(0L, V3ErpRoute.document("/modules/fleet/43"));
        assertEquals(0L, V3ErpRoute.document("//outside.invalid/dms/documents/record/43"));
        assertEquals(0L, V3ErpRoute.document("/dms/documents/record/99999999999999999999999"));
        assertEquals(0L, V3ErpRoute.document(null));
    }

    @Test public void targetIdsRejectJsonCoercion() {
        for (Object id : new Object[]{true, null, "42", 0, -1, 9.9, 9.0, Long.MAX_VALUE})
            assertEquals(0, V3ErpRoute.id(id));
        assertEquals(42L, V3ErpRoute.id(42));
        assertEquals(9007199254740991L, V3ErpRoute.id(9007199254740991L));
    }

    @Test public void actionLabelsNeverBecomeNetworkCommands() {
        assertEquals("uploads", V3ErpRoute.taskList("review"));
        assertEquals("renewals", V3ErpRoute.taskList("renewals"));
        assertNull(V3ErpRoute.taskList("approvals"));
        assertNull(V3ErpRoute.taskList("delete"));
        assertTrue(V3ErpRoute.requestKind("leave"));
        assertFalse(V3ErpRoute.requestKind("serviceDecision"));
    }

    @Test public void requestReviewNeedsExplicitOfficerRouteAndCurrentAccess() {
        assertTrue(V3ErpRoute.proposalReview("proposal", true, true, 12L, 35L));
        assertFalse(V3ErpRoute.proposalReview("proposal", true, true, 12L, 12L));
        assertFalse(V3ErpRoute.proposalReview("proposal", false, true, 12L, 35L));
        assertFalse(V3ErpRoute.proposalReview("proposal", "true", true, 12L, 35L));
        assertFalse(V3ErpRoute.proposalReview("proposal", true, false, 12L, 35L));
        assertFalse(V3ErpRoute.proposalReview("leave", true, true, 12L, 35L));
        assertFalse(V3ErpRoute.proposalReview("approval", true, true, 12L, 35L));
    }

    @Test public void onlyOwnRenewalsUseTheRequestReader() {
        assertTrue(V3ErpRoute.documentRequest("mine", "missing"));
        assertTrue(V3ErpRoute.documentRequest("assigned", "missing"));
        assertTrue(V3ErpRoute.documentRequest("mine", "renewal"));
        assertFalse(V3ErpRoute.documentRequest("assigned", "renewal"));
        assertFalse(V3ErpRoute.documentRequest("parent", "missing"));
        assertFalse(V3ErpRoute.documentRequest("all", "renewal"));
        assertFalse(V3ErpRoute.documentRequest("mine", null));
        assertFalse(V3ErpRoute.documentRequest("mine", "renewals"));
    }

    @Test public void overlappingDocumentNumbersCannotOpenAnotherTypeOrRevision() {
        assertTrue(V3ErpRoute.sameDocumentRequest("mine", "renewal", 7, 4, "renewal", 7L, 4));
        assertTrue(V3ErpRoute.sameDocumentRequest("assigned", "missing", 7, 4, "missing", 7, 4L));
        assertFalse(V3ErpRoute.sameDocumentRequest("mine", "renewal", 7, 4, "missing", 7, 4));
        assertFalse(V3ErpRoute.sameDocumentRequest("mine", "missing", 7, 4, "renewal", 7, 4));
        assertFalse(V3ErpRoute.sameDocumentRequest("assigned", "renewal", 7, 4, "renewal", 7, 4));
        assertFalse(V3ErpRoute.sameDocumentRequest("mine", "renewal", 7, 4, "renewal", 7, 5));
        assertFalse(V3ErpRoute.sameDocumentRequest("mine", "renewal", 7, 4, "renewal", 9, 4));
        assertFalse(V3ErpRoute.sameDocumentRequest("mine", "missing", 7, 4, "missing", "7", 4));
        assertFalse(V3ErpRoute.sameDocumentRequest("mine", "missing", 0, 0, "missing", null, null));
    }

    @Test public void legacyDocumentRouteCanNeverSelectARenewal() {
        assertTrue(V3ErpRoute.documentDestination("documentRequest", "mine", "missing"));
        assertTrue(V3ErpRoute.documentDestination("documentRequest", "assigned", "missing"));
        assertTrue(V3ErpRoute.documentDestination("renewalRequest", "mine", "renewal"));
        assertFalse(V3ErpRoute.documentDestination("renewalRequest", "assigned", "renewal"));
        assertFalse(V3ErpRoute.documentDestination("documentRequest", "mine", "renewal"));
        assertFalse(V3ErpRoute.documentDestination("renewalRequest", "mine", "missing"));
        assertFalse(V3ErpRoute.documentDestination("renewalRequest", "mine", null));
        assertFalse(V3ErpRoute.documentDestination("unknown", "mine", "renewal"));
    }

    @Test public void onlyKnownDocumentActionsHaveConfirmationScreens() {
        assertEquals("Start work", V3ErpRoute.requestAction("start"));
        assertEquals("Submit evidence", V3ErpRoute.requestAction("submit_document"));
        assertEquals("Complete request", V3ErpRoute.requestAction("fulfil"));
        assertEquals("Reject request", V3ErpRoute.requestAction("reject"));
        assertEquals("Cancel request", V3ErpRoute.requestAction("cancel"));
        assertNull(V3ErpRoute.requestAction("approve"));
        assertNull(V3ErpRoute.requestAction("delete"));
        assertNull(V3ErpRoute.requestAction(null));
    }

    @Test public void personalServiceAndTeamReviewCannotSubstituteForEachOther() {
        assertTrue(V3ErpRoute.serviceAllowed(false, 5, 5, true, false));
        assertTrue(V3ErpRoute.serviceAllowed(true, 8, 5, false, true));
        assertTrue(V3ErpRoute.serviceAllowed(true, 8, 0, false, true));
        assertFalse(V3ErpRoute.serviceAllowed(false, 8, 5, true, true));
        assertFalse(V3ErpRoute.serviceAllowed(true, 5, 5, true, true));
        assertFalse(V3ErpRoute.serviceAllowed(false, 5, 5, false, true));
        assertFalse(V3ErpRoute.serviceAllowed(true, 8, 5, true, false));
        assertFalse(V3ErpRoute.serviceAllowed("false", 5, 5, true, true));
    }
}
