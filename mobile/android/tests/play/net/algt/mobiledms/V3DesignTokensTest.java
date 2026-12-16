package net.algt.mobiledms;

import java.io.File;
import java.util.HashMap;
import java.util.Map;
import javax.xml.parsers.DocumentBuilderFactory;
import org.junit.Test;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public final class V3DesignTokensTest {
    @Test public void knownActionsAndUnrecognizedErpGlyphsUseOnlyLocalDrawables() {
        assertEquals(R.drawable.v3_scan, V3Icons.id("upload"));
        assertEquals(R.drawable.v3_attendance, V3Icons.id("attendance"));
        assertEquals(R.drawable.nav_walkie_talkie, V3Icons.id("radio"));
        assertEquals(R.drawable.nav_messages, V3Icons.id("chat"));
        assertEquals(R.drawable.v3_calendar, V3Icons.id("leave"));
        assertEquals(R.drawable.action_offline, V3Icons.id("offline"));
        assertEquals(R.drawable.nav_inbox, V3Icons.id("future-operation"));
        assertEquals(R.drawable.nav_inbox, V3Icons.id("https://example.invalid/remote.svg"));
        assertEquals(R.drawable.nav_inbox, V3Icons.id(null));
    }

    @Test public void textAndActionColorsKeepContrastOnTheirSurfaces() throws Exception {
        File source = new File("res/values/colors.xml");
        if (!source.exists()) source = new File("mobile/android", source.getPath());
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        NodeList tokens = factory.newDocumentBuilder().parse(source).getElementsByTagName("color");
        Map<String, Double> colors = new HashMap<>();
        for (int i = 0; i < tokens.getLength(); i++) {
            Element element = (Element) tokens.item(i);
            String value = element.getTextContent().trim();
            if (!value.matches("#[a-fA-F0-9]{6}")) continue;
            int rgb = Integer.parseInt(value.substring(1), 16);
            double luminance = .2126 * linear(rgb >> 16) + .7152 * linear(rgb >> 8) + .0722 * linear(rgb);
            colors.put(element.getAttribute("name"), luminance);
        }
        for (String background : new String[]{"surface", "panel"}) {
            for (String foreground : new String[]{"text", "text_secondary", "success", "warning", "error"}) {
                assertReadable(colors, foreground, background);
            }
        }
        for (String background : new String[]{"panel", "yellow", "primary_surface", "selected"}) {
            assertReadable(colors, "primary", background);
        }
        assertReadable(colors, "panel", "inverse_surface");
        assertReadable(colors, "warning", "selected");
    }

    private static double linear(int byteValue) {
        double value = (byteValue & 255) / 255.0;
        return value <= .04045 ? value / 12.92 : Math.pow((value + .055) / 1.055, 2.4);
    }

    private static void assertReadable(Map<String, Double> colors, String foreground, String background) {
        double a = colors.get("erp_" + foreground);
        double b = colors.get("erp_" + background);
        double ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        assertTrue(foreground + " on " + background + " contrast " + ratio, ratio >= 4.5);
    }
}
