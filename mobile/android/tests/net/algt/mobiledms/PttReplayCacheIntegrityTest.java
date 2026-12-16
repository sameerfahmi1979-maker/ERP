package net.algt.mobiledms;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.util.Arrays;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

public final class PttReplayCacheIntegrityTest {
    public static void main(String[] args) throws Exception {
        String scope = "account/ptt/channel/participant/7/recording";
        SecretKey key = KeyGenerator.getInstance("AES").generateKey();
        PttWave wave = new PttWave();
        wave.append(8000, 1, 2, new byte[160], 1);
        byte[] wav = wave.finish(true, 1);
        String hash = PttWave.hash(wav);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        EncryptedFiles.encrypt(new ByteArrayInputStream(wav), out, key, scope, PttWave.LIMIT);
        byte[] sealed = out.toByteArray();

        require(Arrays.equals(wav, decode(sealed, key, scope, wav.length, hash)), "valid audio");
        byte[] damaged = sealed.clone();
        damaged[damaged.length - 1] ^= 1;
        require(decode(damaged, key, scope, wav.length, hash) == null, "damaged audio must be a cache miss");
        require(decode(Arrays.copyOf(sealed, 10), key, scope, wav.length, hash) == null, "truncated sealed audio");
        require(decode(sealed, key, scope + "/other", wav.length, hash) == null, "wrong scope");
        require(decode(sealed, key, scope, wav.length - 1, hash) == null, "wrong byte count");
        byte[] changed = wav.clone();
        changed[44] ^= 1;
        require(decode(sealed, key, scope, wav.length, PttWave.hash(changed)) == null, "wrong hash");
        System.out.println("PASS canonical, damaged, truncated, scope, size and hash replay cache cases");
    }

    private static byte[] decode(byte[] sealed, SecretKey key, String scope, int length, String hash) throws Exception {
        return PttReplayCache.readCheckedAudio(new ByteArrayInputStream(sealed), key, scope, length, hash);
    }

    private static void require(boolean okay, String caseName) {
        if (!okay) throw new AssertionError(caseName);
    }
}
