package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public final class V3DocumentPolicyTest {
    @Test public void directPreviewRequiresCurrentAuthorizedOriginal() {
        assertTrue(V3DocumentPolicy.direct(18, 18, "original", true, true, 2048));
        assertFalse(V3DocumentPolicy.direct(18, 17, "original", true, true, 2048));
        assertFalse(V3DocumentPolicy.direct(18, 18, "attachment", true, true, 2048));
        assertFalse(V3DocumentPolicy.direct(18, 18, "original", false, true, 2048));
        assertFalse(V3DocumentPolicy.direct(18, 18, "original", true, false, 2048));
        assertFalse(V3DocumentPolicy.direct(18, 18, "original", true, true, 0));
        assertFalse(V3DocumentPolicy.direct(0, 0, "original", true, true, 2048));
    }

    @Test public void recipientLinkIsLimitedToEligibleCurrentFiles() {
        assertTrue(V3DocumentPolicy.link(true, false, 41, 41, true, true));
        assertFalse(V3DocumentPolicy.link(true, false, 41, 41, false, true));
        assertFalse(V3DocumentPolicy.link(true, false, 41, 41, true, false));
        assertFalse(V3DocumentPolicy.link(true, false, 41, 40, true, true));
        assertFalse(V3DocumentPolicy.link(false, false, 41, 41, true, true));
        assertFalse(V3DocumentPolicy.link(true, true, 41, 41, true, true));
    }

    @Test public void rasterKeepsTextLegibleAndBoundsMemory() {
        int[] portrait = V3DocumentPolicy.pdfRaster(595, 842);
        int[] landscape = V3DocumentPolicy.pdfRaster(842, 595);
        assertTrue(portrait[0] > 1000);
        assertEquals(portrait[0], landscape[1]);
        assertEquals(portrait[1], landscape[0]);
        for (int[] size : new int[][]{portrait, landscape, V3DocumentPolicy.pdfRaster(20000, 20000),
                V3DocumentPolicy.pdfRaster(Integer.MAX_VALUE, 1)}) {
            assertTrue(size[0] > 0 && size[1] > 0);
            assertTrue((long) size[0] * size[1] <= 2_000_000);
            assertTrue(Math.max(size[0], size[1]) <= 4096);
        }
    }
}
