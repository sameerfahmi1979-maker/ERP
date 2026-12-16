package net.algt.mobiledms;

/** Presentation eligibility only. ERP rechecks the source for each transfer. */
final class V3DocumentPolicy {
    private V3DocumentPolicy() {}

    static boolean direct(long version, long fileVersion, String role, boolean docPreview,
                          boolean filePreview, long size) {
        return version > 0 && version == fileVersion && "original".equals(role)
            && docPreview && filePreview && size > 0;
    }

    static boolean link(boolean mayShare, boolean employeeFolder, long current, long selected,
                        boolean preview, boolean download) {
        return mayShare && !employeeFolder && current > 0 && current == selected && preview && download;
    }

    /** PDF points are often just 595 by 842. Render enough pixels for zooming small text. */
    static int[] pdfRaster(int width, int height) {
        if (width < 1 || height < 1) throw new IllegalArgumentException("Invalid page dimensions.");
        double scale = Math.min(4096d / Math.max(width, height),
            Math.sqrt(2_000_000d / ((double) width * height)));
        return new int[] {Math.max(1, (int) (width * scale)), Math.max(1, (int) (height * scale))};
    }
}
