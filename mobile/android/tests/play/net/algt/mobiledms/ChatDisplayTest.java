package net.algt.mobiledms;

import java.time.LocalDate;
import java.time.ZoneId;
import java.util.Locale;
import org.junit.Test;
import static org.junit.Assert.*;

public class ChatDisplayTest {
    @Test public void labelsAreShortAndUnicodeSafe() {
        assertEquals("SF", ChatDisplay.initials(" Sameer  Ibrahim Fahmi "));
        assertEquals("مف", ChatDisplay.initials("مُنير فهمي"));
        assertEquals("😀", ChatDisplay.initials("😀"));
        assertEquals("?", ChatDisplay.initials("  "));
        assertEquals("Hello team",ChatDisplay.preview(" Hello\nteam ",false,false,false));
        assertEquals("Message deleted",ChatDisplay.preview("old text",true,true,true));
        assertEquals("Protected document",ChatDisplay.preview("   ",false,true,false));
        assertEquals("Attachment",ChatDisplay.preview("",false,false,true));
        assertEquals("",ChatDisplay.preview("",false,false,false));
        assertEquals("Protected document",ChatDisplay.preview("https://erp.algt.net/api/mobile/dms/shared#secret",false,false,false));
        assertEquals("Protected document",ChatDisplay.preview("Caption",false,true,false));
        assertEquals("Protected document",ChatDisplay.preview("ALGT-ERP://DMS/Share/secret",false,false,false));
    }
    @Test public void timestampsUseTheLocalDateAndInvalidRowsSortLast() {
        ZoneId zone=ZoneId.of("Asia/Dubai");
        LocalDate today=LocalDate.of(2026,12,16);
        assertEquals("12:30 AM",ChatDisplay.time("2026-12-15T20:30:00+00:00",zone,today,Locale.US));
        assertEquals("Yesterday",ChatDisplay.time("2026-12-15T18:00:00Z",zone,today,Locale.US));
        assertEquals("13 Dec",ChatDisplay.time("2026-12-13T13:30:30Z",zone,today,Locale.US));
        assertEquals("",ChatDisplay.time("invalid",zone,today,Locale.US));
        assertTrue(ChatDisplay.instant("2026-12-13T13:30:30Z").isAfter(ChatDisplay.instant("")));
    }
    @Test public void readIndicatorNeedsAnActualPeerReceipt() {
        assertFalse(ChatDisplay.read("5",""));
        assertFalse(ChatDisplay.read("5","4"));
        assertFalse(ChatDisplay.read("5","9223372036854775808"));
        assertTrue(ChatDisplay.read("5","5"));
        assertTrue(ChatDisplay.read("5","6"));
    }
}
