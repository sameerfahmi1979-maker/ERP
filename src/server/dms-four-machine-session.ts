import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";

const id = z.int().positive();
const identifier = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const bindingSchema = z.object({
  companyId: id, branchId: id, serviceId: identifier, agent: z.string().regex(/^(intake|ai_fill|review|lifecycle)$/),
  sourceKey: identifier, actorId: id, authUserId: z.uuid(), buildRevision: identifier,
  token: z.string().regex(/^[A-Za-z0-9_.~-]{32,512}$/),
});
export type MachineBinding = z.infer<typeof bindingSchema>;
const leaseSchema = z.strictObject({
  sessionId: z.uuid(), revision: id, sealed: z.string().min(96).max(32_768), refresh: z.boolean(),
});
const tokensSchema = z.strictObject({
  accessToken: z.string().max(8192).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/),
  refreshToken: z.string().min(1).max(4096).regex(/^\S+$/),
});
type Tokens = z.infer<typeof tokensSchema>;
const claimsSchema = z.object({ sub: z.uuid(), role: z.literal("authenticated"), session_id: z.uuid(), exp: id });
const unavailable = () => new Error("DMS machine session unavailable");
const ivSize = 12;
const tagSize = 16;

function decodeBase64(text: string) {
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw unavailable();
  return bytes;
}

function encryptionKey(binding: MachineBinding) {
  const key = decodeBase64(process.env.DMS_MACHINE_ENCRYPTION_KEY ?? "");
  if (key.length !== 32 || key.equals(Buffer.from(binding.token, "utf8")) ||
      key.toString("base64url") === binding.token || key.toString("hex") === binding.token.toLowerCase()) {
    throw unavailable();
  }
  return key;
}

// Build and credential rotation are checked by the database at take time.
// The encrypted session remains bound to this principal and source across releases.
function associatedData(b: MachineBinding, sessionId: string) {
  return Buffer.from(JSON.stringify(["dms-machine-session/v1", b.companyId, b.branchId, b.serviceId,
    b.agent, b.sourceKey, b.actorId, b.authUserId, sessionId]));
}

// This is a consistency check on the encrypted pair. The route must still
// verify the returned JWT through getUser and f03_current_session_valid.
function tokenExpiry(binding: MachineBinding, sessionId: string, tokens: Tokens) {
  const payload = tokens.accessToken.split(".")[1];
  const decoded = Buffer.from(payload, "base64url");
  if (decoded.toString("base64url") !== payload) throw unavailable();
  const claims = claimsSchema.parse(JSON.parse(decoded.toString("utf8")));
  if (claims.sub !== binding.authUserId || claims.session_id !== sessionId) throw unavailable();
  return claims.exp;
}

/** Server-side provisioning of an independently authenticated worker session. */
export function sealDmsMachineSession(binding: MachineBinding, sessionId: string, tokens: Tokens): string {
  try {
    const b = bindingSchema.parse(binding);
    const pair = tokensSchema.parse(tokens);
    tokenExpiry(b, z.uuid().parse(sessionId), pair);
    const iv = randomBytes(ivSize);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey(b), iv);
    cipher.setAAD(associatedData(b, sessionId));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(pair), "utf8"), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    if (sealed.length > 32_768) throw unavailable();
    return sealed;
  } catch {
    throw unavailable();
  }
}

function openSession(b: MachineBinding, sessionId: string, sealed: string) {
  const data = decodeBase64(sealed);
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(b), data.subarray(0, ivSize));
  decipher.setAAD(associatedData(b, sessionId));
  decipher.setAuthTag(data.subarray(ivSize, ivSize + tagSize));
  const plaintext = Buffer.concat([decipher.update(data.subarray(ivSize + tagSize)), decipher.final()]);
  return tokensSchema.parse(JSON.parse(plaintext.toString("utf8")));
}

async function renew(refreshToken: string) {
  // GoTrue retries transport and gateway errors by default. A lost rotation
  // response must instead leave the database nonce unresolved for recovery.
  let sent = false;
  const failure = () => Response.json({ message: "Session unavailable" }, { status: 400 });
  const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (url, init) => {
        if (sent) return failure();
        sent = true;
        try {
          const response = await fetch(url, {
            ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
          });
          if (response.ok) return response;
          await response.body?.cancel();
        } catch { /* Never pass a retryable error or provider details to the SDK. */ }
        return failure();
      },
    },
  });
  const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session) throw unavailable();
  return data.session;
}

export async function getDmsMachineAccessToken(binding: MachineBinding, nonce: string): Promise<string> {
  try {
    const b = bindingSchema.parse(binding);
    z.uuid().parse(nonce);
    const admin = createAdminClient();
    const taken = await admin.rpc("dms_machine_take_session", {
      p_company: b.companyId, p_branch: b.branchId, p_worker: b.serviceId, p_stage: b.agent, p_source: b.sourceKey,
      p_actor: b.actorId, p_uid: b.authUserId, p_build: b.buildRevision, p_nonce: nonce,
      p_key_hash: createHash("sha256").update(b.token).digest("hex"),
    }).retry(false);
    if (taken.error) throw unavailable();
    const { sessionId, revision, sealed, refresh } = leaseSchema.parse(taken.data);
    const pair = openSession(b, sessionId, sealed);
    const expiry = tokenExpiry(b, sessionId, pair);
    if (!refresh) {
      if (expiry <= Date.now() / 1000 + 420) throw unavailable();
      return pair.accessToken;
    }

    const renewed = await renew(pair.refreshToken);
    if (renewed.user.id !== b.authUserId) throw unavailable();
    const next = tokensSchema.parse({ accessToken: renewed.access_token, refreshToken: renewed.refresh_token });
    const nextExpiry = tokenExpiry(b, sessionId, next);
    if (nextExpiry <= Date.now() / 1000 + 420) throw unavailable();
    const rotated = await admin.rpc("dms_machine_rotate_session", {
      p_worker: b.serviceId, p_revision: revision, p_nonce: nonce, p_session: sessionId,
      p_sealed: sealDmsMachineSession(b, sessionId, next), p_expires_at: new Date(nextExpiry * 1000).toISOString(),
    }).retry(false);
    if (rotated.error || rotated.data !== true) throw unavailable();
    return next.accessToken;
  } catch {
    throw unavailable();
  }
}
