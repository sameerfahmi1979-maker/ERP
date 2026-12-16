package net.algt.mobiledms;

import java.util.regex.Pattern;

/** Fixed-origin, canonical binary paths. Never accept a URL supplied by a notification or message. */
final class CommunicationPath {
    private static final String UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
    private static final Pattern RELAY = Pattern.compile("/ptt/relay/" + UUID + "/frames/(?:0|[1-9][0-9]?|1[0-9]{2}|2[0-3][0-9])");
    static boolean valid(String path, String method) {
        if (path == null || method == null) return false;
        if (path.startsWith("/ptt/relay/"))
            return ("GET".equals(method) || "PUT".equals(method)) && RELAY.matcher(path).matches();
        if ("POST".equals(method))
            return "/export".equals(path) || path.matches("/(uploads|ptt/uploads)/" + UUID);
        if (!"GET".equals(method)) return false;
        if (path.startsWith("/avatars/")) {
            String id = path.substring("/avatars/".length());
            if (!id.matches("[1-9][0-9]{0,18}")) return false;
            try { return Long.parseLong(id) > 0; } catch (NumberFormatException invalid) { return false; }
        }
        return path.matches("/(attachments|ptt/recordings)/" + UUID + "\\?mode=(participant|review)");
    }
}
