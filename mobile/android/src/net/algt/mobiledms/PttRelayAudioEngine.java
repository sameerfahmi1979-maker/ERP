package net.algt.mobiledms;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.SystemClock;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;
import java.util.function.LongSupplier;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** One finite, authenticated relay grant and one native audio device per turn. */
final class PttRelayAudioEngine implements AutoCloseable {
    static final String TRANSPORT = "erp_relay_v1";
    static final int RATE = 16_000, FRAME_MS = 250, FRAME_BYTES = 8000, MAX_FRAMES = 240;
    static final long RELEASE_LEAD_MS = 2000;
    private static final int MAX_ATTEMPTS = 480;
    private static final int BUFFER_LIMIT = 4 * FRAME_BYTES;
    static final long MAX_DRAIN_MS = 4L * FRAME_MS;
    private static final String BINARY = "application/octet-stream";
    private static final class ClosedByRelay extends IOException {}
    private static final class RelayDenied extends IOException {}

    static final class Grant {
        final String lease, ticket;
        final int firstSequence, maxFrames, maxAttempts;
        final long deadline, wallDeadline;

        Grant(String lease, String expectedLease, String ticket, String transport, int firstSequence,
              int maxFrames, int maxAttempts, int frameBytes, int frameMs, long deadline, long now, long wallDeadline,
              boolean publish) throws IOException {
            if (!TRANSPORT.equals(transport) || !lease.equals(expectedLease)
                || !CommunicationPath.valid(path(lease, firstSequence), publish ? "PUT" : "GET")
                || ticket == null || ticket.length() != 80 || !ticket.matches("[a-f0-9-]{36}\\.[A-Za-z0-9_-]{43}")
                || (publish && firstSequence != 0) || maxFrames <= firstSequence || maxFrames > MAX_FRAMES
                || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS || frameBytes != FRAME_BYTES || frameMs != FRAME_MS
                || deadline <= now || deadline - now > PttState.MAX_TURN_MS)
                throw new IOException("Invalid Walkie-Talkie relay grant.");
            this.lease = lease;
            this.ticket = ticket;
            this.firstSequence = firstSequence;
            this.maxFrames = maxFrames;
            this.maxAttempts = maxAttempts;
            this.deadline = deadline;
            this.wallDeadline = wallDeadline;
        }

        static Grant parse(JSONObject data, String lease, long floorDeadline, long floorWall, boolean publish) throws Exception {
            long now = PttService.now();
            long mediaWall = PttService.expiresAt(data);
            long remaining = Math.min(PttState.MAX_TURN_MS, mediaWall - System.currentTimeMillis());
            long deadline = deadline(floorDeadline, now + remaining, publish);
            return new Grant(data.getString("leaseId"), lease, data.getString("ticket"), data.getString("transport"),
                data.getInt("firstSequence"), data.getInt("maxFrames"), data.getInt("maxAttempts"),
                data.getInt("frameBytes"), data.getInt("frameMs"), deadline, now, deadline(floorWall, mediaWall, publish), publish);
        }

        static long deadline(long floorDeadline, long mediaDeadline, boolean publish) {
            return Math.min(floorDeadline, mediaDeadline) - (publish ? RELEASE_LEAD_MS : 0);
        }

        boolean alive(long elapsed, long wall) { return elapsed < deadline && wall < wallDeadline; }
    }

    static final class Cursor {
        private final Grant grant;
        private int sequence, remaining;
        Cursor(Grant grant) {
            this.grant = grant;
            sequence = grant.firstSequence;
            remaining = grant.maxAttempts;
        }
        boolean complete() { return sequence >= grant.maxFrames; }
        int reserve(long now) throws IOException {
            if (remaining == 0 || complete() || now >= grant.deadline)
                throw new IOException("Walkie-Talkie relay admission ended.");
            remaining--;
            return sequence;
        }
        void accepted() { sequence++; }
    }

    private final ErpApi api;
    private final boolean publish;
    private final Grant grant;
    private final BooleanSupplier authorized;
    private final Handler main;
    private final Executor io;
    private final Runnable connected, failed, completed;
    private final AtomicReference<HttpsURLConnection> request = new AtomicReference<>();
    private final Object audioLock = new Object();
    private volatile boolean closed, finishInput, received, sent;
    private boolean reported;
    private AudioRecord recorder;
    private AudioTrack output;
    private int submitted;

    PttRelayAudioEngine(ErpApi api, boolean publish, Grant grant, BooleanSupplier authorized, Handler main,
                       Executor io, Runnable connected, Runnable failed, Runnable completed) {
        this.api = api;
        this.publish = publish;
        this.grant = grant;
        this.authorized = authorized;
        this.main = main;
        this.io = io;
        this.connected = connected;
        this.failed = failed;
        this.completed = completed;
    }

    static String path(String lease, int sequence) { return "/ptt/relay/" + lease + "/frames/" + sequence; }

    boolean current() { return !closed && grant.alive(PttService.now(),System.currentTimeMillis()) && authorized.getAsBoolean(); }
    boolean receivedSamples() { return received; }
    boolean sentSamples() { return sent; }
    private void checkCurrent() throws IOException {
        if (!current()) throw new IOException("Walkie-Talkie relay ended.");
    }

    void run() {
        byte[] frame = new byte[FRAME_BYTES];
        short[] samples = new short[FRAME_BYTES / 2];
        Cursor cursor = new Cursor(grant);
        Runnable outcome;
        try {
            checkCurrent();
            if (publish) {
                openRecorder();
                while (!cursor.complete()) {
                    captureFrame(samples, frame);
                    transfer(cursor.reserve(PttService.now()), frame);
                    sent = true;
                    cursor.accepted();
                    reportConnected();
                }
            } else {
                receiveFrames(cursor,frame,samples);
                drain(grant.deadline,submitted,PttService::now,this::current,this::playbackHead,
                    () -> SystemClock.sleep(8));
            }
            outcome = completed;
        } catch (ClosedByRelay stopped) {
            // A 410 also covers expired or revoked grants. Only a newly authorized replay can recover it.
            outcome = publish ? failed : completed;
        } catch (Exception denied) {
            outcome = !(denied instanceof RelayDenied) && !grant.alive(PttService.now(),System.currentTimeMillis())
                ? completed : failed;
        } finally {
            Arrays.fill(frame, (byte) 0);
            Arrays.fill(samples, (short) 0);
            disposeAudio();
        }
        Runnable callback = outcome;
        main.post(() -> { if (!closed) callback.run(); });
    }

    private void receiveFrames(Cursor cursor, byte[] frame, short[] samples) throws Exception {
        while (!cursor.complete() && !finishInput) {
            long started = PttService.now();
            if (!transfer(cursor.reserve(started), frame)) {
                while (!finishInput && PttService.now() - started < FRAME_MS) waitForAudio();
                continue;
            }
            playFrame(samples, frame);
            cursor.accepted();
        }
    }

    void finishInput() { finishInput = true; }

    static void drain(long deadline, int submitted, LongSupplier clock, BooleanSupplier current,
                      IntSupplier played, Runnable wait) {
        if (submitted == 0) return;
        long until = Math.min(deadline, clock.getAsLong() + MAX_DRAIN_MS);
        while (clock.getAsLong() < until && current.getAsBoolean() && played.getAsInt() < submitted)
            wait.run();
    }

    private static int audioBuffer(int minimum) throws IOException {
        if (minimum <= 0 || minimum > BUFFER_LIMIT) throw new IOException("Walkie-Talkie audio unavailable.");
        return Math.max(FRAME_BYTES, minimum);
    }

    private void openRecorder() throws IOException {
        synchronized (audioLock) {
            checkCurrent();
            int channel = AudioFormat.CHANNEL_IN_MONO;
            int format = AudioFormat.ENCODING_PCM_16BIT;
            int buffer = audioBuffer(AudioRecord.getMinBufferSize(RATE, channel, format));
            try {
                recorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, RATE, channel, format, buffer);
                if (recorder.getState() != AudioRecord.STATE_INITIALIZED)
                    throw new IOException("Walkie-Talkie microphone unavailable.");
                recorder.startRecording();
                if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING)
                    throw new IOException("Walkie-Talkie microphone unavailable.");
            } catch (SecurityException revoked) {
                throw new IOException("Walkie-Talkie microphone access is required.", revoked);
            }
        }
    }

    private void captureFrame(short[] samples, byte[] frame) throws Exception {
        int offset = 0;
        while (offset < samples.length) {
            int count;
            synchronized (audioLock) {
                checkCurrent();
                count = recorder.read(samples, offset, samples.length - offset, AudioRecord.READ_NON_BLOCKING);
            }
            if (count < 0) throw new IOException("Walkie-Talkie microphone interrupted.");
            offset += count;
            if (count == 0) waitForAudio();
        }
        encode(samples, frame);
    }

    private void openOutput() throws IOException {
        int channel = AudioFormat.CHANNEL_OUT_MONO;
        int format = AudioFormat.ENCODING_PCM_16BIT;
        int buffer = audioBuffer(AudioTrack.getMinBufferSize(RATE, channel, format));
        output = new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(RATE)
                .setChannelMask(channel).setEncoding(format).build())
            .setBufferSizeInBytes(buffer).setTransferMode(AudioTrack.MODE_STREAM).build();
        if (output.getState() != AudioTrack.STATE_INITIALIZED)
            throw new IOException("Walkie-Talkie playback unavailable.");
        if (Build.VERSION.SDK_INT >= 31)
            output.setStartThresholdInFrames(Math.min(FRAME_BYTES / 2, output.getBufferSizeInFrames()));
        output.play();
    }

    private void playFrame(short[] samples, byte[] frame) throws Exception {
        decode(frame, samples);
        int offset = 0;
        while (offset < samples.length && !finishInput) {
            int count;
            synchronized (audioLock) {
                checkCurrent();
                if (output == null) openOutput();
                count = output.write(samples, offset, samples.length - offset, AudioTrack.WRITE_NON_BLOCKING);
                if (count > 0) submitted += count;
                observePlayback();
            }
            if (count < 0) throw new IOException("Walkie-Talkie playback interrupted.");
            offset += count;
            if (count == 0) waitForAudio();
        }
    }

    void checkInbound() {
        if (publish || !current()) return;
        playbackHead();
    }

    private int playbackHead() {
        synchronized (audioLock) {
            return current() ? observePlayback() : 0;
        }
    }

    private int observePlayback() {
        int played = output == null ? 0 : output.getPlaybackHeadPosition();
        if (played > 0) {
            received = true;
            if (!closed) reportConnected();
        }
        return played;
    }

    private void reportConnected() {
        if (reported) return;
        reported = true;
        main.post(() -> { if (current()) connected.run(); });
    }

    private void waitForAudio() throws IOException {
        checkCurrent();
        SystemClock.sleep(8);
    }

    private boolean transfer(int sequence, byte[] frame) throws Exception {
        checkCurrent();
        ErpApi.ProtectedConnection protectedConnection = api.communicationsConnection(
            path(grant.lease, sequence), publish ? "PUT" : "GET", this::current);
        HttpsURLConnection connection = protectedConnection.connection;
        request.set(connection);
        try {
            checkCurrent();
            int timeout = (int) Math.max(1, Math.min(1500, grant.deadline - PttService.now()));
            connection.setConnectTimeout(timeout);
            connection.setReadTimeout(timeout);
            connection.setRequestProperty("X-PTT-Relay-Ticket", grant.ticket);
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (publish) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", BINARY);
                connection.setFixedLengthStreamingMode(FRAME_BYTES);
                try (OutputStream body = connection.getOutputStream()) {
                    checkCurrent();
                    body.write(frame);
                }
            }
            int status = connection.getResponseCode();
            if (status == 401 || status == 403) throw new RelayDenied();
            checkCurrent();
            if (status == 410) throw new ClosedByRelay();
            if (status == 204) return publish;
            if (publish || status != 200
                || !validFrameHeaders(connection.getContentType(), connection.getHeaderField("Content-Length"),
                    connection.getContentEncoding()))
                throw new IOException("Walkie-Talkie relay frame unavailable.");
            try (InputStream body = connection.getInputStream()) {
                readFrame(body, frame, this::current);
            }
            return true;
        } finally {
            if (request.compareAndSet(connection, null)) connection.disconnect();
        }
    }

    static boolean validFrameHeaders(String type, String length, String encoding) {
        return BINARY.equals(type) && Integer.toString(FRAME_BYTES).equals(length)
            && (encoding == null || "identity".equalsIgnoreCase(encoding));
    }

    static void readFrame(InputStream body, byte[] frame, BooleanSupplier current) throws IOException {
        int offset = 0;
        while (offset < FRAME_BYTES) {
            if (!current.getAsBoolean()) throw new IOException("Walkie-Talkie relay ended.");
            int count = body.read(frame, offset, FRAME_BYTES - offset);
            if (count <= 0) throw new IOException("Incomplete Walkie-Talkie relay frame.");
            offset += count;
        }
        if (!current.getAsBoolean() || body.read() != -1 || !current.getAsBoolean())
            throw new IOException("Invalid Walkie-Talkie relay frame.");
    }

    static void encode(short[] samples, byte[] frame) {
        for (int i = 0; i < samples.length; i++) {
            frame[2 * i] = (byte) samples[i];
            frame[2 * i + 1] = (byte) (samples[i] >>> 8);
        }
    }

    static void decode(byte[] frame, short[] samples) {
        for (int i = 0; i < samples.length; i++)
            samples[i] = (short) ((frame[2 * i] & 0xff) | (frame[2 * i + 1] << 8));
    }

    @Override public void close() {
        closed = true;
        disposeAudio();
        HttpsURLConnection connection = request.getAndSet(null);
        if (connection != null) io.execute(connection::disconnect);
    }

    private void disposeAudio() {
        synchronized (audioLock) {
            if (recorder != null) {
                try { recorder.stop(); } catch (RuntimeException ignored) {}
                recorder.release();
                recorder = null;
            }
            if (output != null) {
                observePlayback();
                try {
                    output.pause();
                    output.flush();
                } catch (RuntimeException ignored) {}
                output.release();
                output = null;
            }
        }
    }
}
