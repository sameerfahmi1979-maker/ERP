package net.algt.mobiledms;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Arrays;
import org.junit.Test;

public final class PttRelayAudioEngineTest {
    private static final String LEASE = "aabbccdd-1234-4234-8234-aabbccddeeff";
    private static final String TICKET = LEASE + ".0123456789012345678901234567890123456789012";
    private static final String MODE = PttRelayAudioEngine.TRANSPORT;
    private static final long NOW = 50_000, DEADLINE = 55_000;
    private static final long WALL_END = 1_720_000_000_000L;

    private static PttRelayAudioEngine.Grant grant(int first, int frames, int attempts, boolean publish) throws IOException {
        return new PttRelayAudioEngine.Grant(LEASE, LEASE, TICKET, MODE,
            first, frames, attempts, 8000, 250, DEADLINE, NOW, WALL_END, publish);
    }

    @Test public void pendingFramesSpendAttemptsWithoutMovingTheSequence() throws Exception {
        PttRelayAudioEngine.Cursor cursor = new PttRelayAudioEngine.Cursor(grant(5, 8, 3, false));
        assertEquals(5, cursor.reserve(NOW));
        assertEquals(5, cursor.reserve(NOW + 250));
        cursor.accepted();
        assertEquals(6, cursor.reserve(NOW + 500));
        assertThrows(IOException.class, () -> cursor.reserve(NOW + 750));
        assertFalse(cursor.complete());
    }

    @Test public void deadlineAndExclusiveFrameCeilingDenyFurtherRequests() throws Exception {
        PttRelayAudioEngine.Cursor cursor = new PttRelayAudioEngine.Cursor(grant(239, 240, 4, false));
        assertThrows(IOException.class, () -> cursor.reserve(DEADLINE));
        assertEquals(239, cursor.reserve(DEADLINE - 1));
        cursor.accepted();
        assertTrue(cursor.complete());
        assertThrows(IOException.class, () -> cursor.reserve(DEADLINE - 1));
    }

    @Test public void malformedOrCrossTransportGrantsFailClosed() {
        assertThrows(IOException.class, () -> grant(1, 240, 3, true));
        assertThrows(IOException.class, () -> grant(239, 239, 3, false));
        assertThrows(IOException.class, () -> grant(0, 241, 3, false));
        assertThrows(IOException.class, () -> grant(0, 240, 0, false));
        assertThrows(IOException.class, () -> grant(0, 240, 481, false));
        for (String rejected : new String[]{"cloudflare_sfu", "", "erp_relay_v2"})
            assertThrows(IOException.class, () -> new PttRelayAudioEngine.Grant(LEASE, LEASE,
                TICKET, rejected, 0, 240, 300, 8000, 250, DEADLINE, NOW, WALL_END, false));
        assertThrows(IOException.class, () -> new PttRelayAudioEngine.Grant(LEASE, "other-lease",
            TICKET, MODE, 0, 240, 300, 8000, 250, DEADLINE, NOW, WALL_END, false));
        assertThrows(IOException.class, () -> new PttRelayAudioEngine.Grant(LEASE, LEASE,
            "claim\r\nsignature", MODE, 0, 240, 300, 8000, 250, DEADLINE, NOW, WALL_END, false));
    }

    @Test public void publisherStopsEarlyEnoughForScopedReplayFinalization() {
        assertEquals(52_000, PttRelayAudioEngine.Grant.deadline(55_000, 54_000, true));
        assertEquals(52_000, PttRelayAudioEngine.Grant.deadline(54_000, 55_000, true));
        assertEquals(54_000, PttRelayAudioEngine.Grant.deadline(55_000, 54_000, false));
    }

    @Test public void normalEndLetsAnInitiallyBufferedShortFrameReachThePlaybackHead() {
        long[] time = {NOW};
        int[] played = {0};
        PttRelayAudioEngine.drain(DEADLINE, 4000, () -> time[0], () -> true, () -> played[0],
            () -> { time[0] += 125; played[0] += 2000; });
        assertEquals(4000, played[0]);
        assertEquals(NOW + 250, time[0]);
    }

    @Test public void stalledOutputCannotExceedTheDrainOrLeaseDeadline() {
        long[] time = {NOW};
        Runnable wait = () -> time[0] += 50;
        PttRelayAudioEngine.drain(DEADLINE, 4000, () -> time[0], () -> true, () -> 0, wait);
        assertEquals(NOW + PttRelayAudioEngine.MAX_DRAIN_MS, time[0]);
        time[0] = NOW;
        PttRelayAudioEngine.drain(NOW + 100, 4000, () -> time[0], () -> true, () -> 0, wait);
        assertEquals(NOW + 100, time[0]);
    }

    @Test public void wallClockExpiryOrLostAuthorityCutsOffTheNextPlaybackHeadPoll() throws Exception {
        PttRelayAudioEngine.Grant grant = grant(0, 240, 480, false);
        long[] elapsed = {NOW};
        long[] wall = {WALL_END - 20};
        int[] headChecks = {0};
        PttRelayAudioEngine.drain(grant.deadline, 4000, () -> elapsed[0], () -> grant.alive(elapsed[0], wall[0]),
            () -> headChecks[0]++, () -> { elapsed[0] += 8; wall[0] = WALL_END; });
        assertEquals(1, headChecks[0]);
        assertFalse(grant.alive(DEADLINE, WALL_END - 1));
        assertTrue(grant.alive(DEADLINE - 1, WALL_END - 1));

        boolean[] authorized = {true};
        PttRelayAudioEngine.drain(grant.deadline, 4000, () -> elapsed[0], () -> authorized[0],
            () -> headChecks[0]++, () -> authorized[0] = false);
        assertEquals(2, headChecks[0]);
    }

    @Test public void automaticReplayRequiresCurrentScopeAndNoSamplesPlayed() {
        assertTrue(PttService.replayAfterRelay(false, true));
        assertFalse(PttService.replayAfterRelay(true, true));
        assertFalse(PttService.replayAfterRelay(false, false));
        assertFalse(PttService.replayAfterRelay(true, false));
    }

    @Test public void frameHeadersRequireIdentityAndExactPcmLength() {
        String binary = "application/octet-stream";
        assertTrue(PttRelayAudioEngine.validFrameHeaders(binary, "8000", null));
        assertTrue(PttRelayAudioEngine.validFrameHeaders(binary, "8000", "identity"));
        assertFalse(PttRelayAudioEngine.validFrameHeaders(binary, "8000", "gzip"));
        assertFalse(PttRelayAudioEngine.validFrameHeaders(binary, "8001", null));
        assertFalse(PttRelayAudioEngine.validFrameHeaders(binary, null, null));
        assertFalse(PttRelayAudioEngine.validFrameHeaders("text/html", "8000", null));
    }

    @Test public void frameDecodeRejectsShortLongAndRevokedResponseBodies() throws Exception {
        byte[] frame = new byte[8000], pcm = new byte[8000];
        Arrays.fill(pcm, (byte) 0x32);
        PttRelayAudioEngine.readFrame(new ByteArrayInputStream(pcm), frame, () -> true);
        assertArrayEquals(pcm, frame);
        for (int length : new int[]{0, 7999, 8001})
            assertThrows(IOException.class, () -> PttRelayAudioEngine.readFrame(
                new ByteArrayInputStream(new byte[length]), frame, () -> true));
        int[] checks = {0};
        assertThrows(IOException.class, () -> PttRelayAudioEngine.readFrame(
            new ByteArrayInputStream(pcm), frame, () -> ++checks[0] < 2));
    }

    @Test public void signedSamplesUseLittleEndianOnTheWire() {
        short[] samples = {0x1234, -1, Short.MIN_VALUE, 0, Short.MAX_VALUE};
        byte[] bytes = new byte[2 * samples.length];
        PttRelayAudioEngine.encode(samples, bytes);
        assertArrayEquals(new byte[]{0x34, 0x12, -1, -1, 0, -128, 0, 0, -1, 127}, bytes);
        short[] decoded = new short[samples.length];
        PttRelayAudioEngine.decode(bytes, decoded);
        assertArrayEquals(samples, decoded);
    }
}
