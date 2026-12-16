import "server-only";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { createMobileSupabaseClient } from "@/lib/supabase/mobile-request";
import type { CommunicationActor } from "./access";
import { decimal, id, type CommunicationCommand } from "./contracts";
import { admitOperation, boundedBytes, CommunicationHttpError, hasErpSessionCookie, privateHeaders, rpcFailure, userRpc } from "./http";
import { communicationFeatureEnabled, manualCommunicationDeployment, manualCommunicationModeEnabled, pttRelayModeSelected } from "./providers/config";
import { deletePartialPttRecording, dispatchPttRecording, uploadPttRecording } from "./ptt-recordings";

const transport = "erp_relay_v1";
const frameBytes = 8000;
const frameMs = 250;
const maxFrames = 240;
const maxAttempts = 480;
const transferMs = 1500;
const maxTurns = 16;
const maxGrants = 256;
const releaseGraceMs = 2500;
const cleanupPollMs = 5000;
const cleanupHoldMs = 15000;
const frameHeaders = { ...privateHeaders, Vary: "Authorization, X-PTT-Relay-Ticket" };

const handset = { channelId: id, epoch: id };
const press = z.strictObject({ ...handset, pressId: id });
const listen = z.strictObject({ ...handset, leaseId: id });
const release = z.strictObject({ ...handset, leaseId: id, complete: z.boolean() });
const originGrant = z.strictObject({
  ...handset, granted: z.literal(true), grantId: id, leaseId: id, frameAuthKey: id,
  membershipEpisode: decimal, expiresAt: z.iso.datetime({ offset: true }),
  admissionEndsAt: z.iso.datetime({ offset: true }), attemptLimit: z.number().int().min(1).max(maxAttempts),
});
const rejectedGrant = z.strictObject({ granted: z.literal(false), reason: z.enum(["busy", "ended", "archived"]) });
const sourceRelease = z.object({ released: z.boolean(), endReason: z.enum(["released", "expired", "revoked"]).nullable() });
const sentRecording = z.object({ success: z.literal(true), data: z.object({ state: z.literal("sent") }) });

type Grant = z.infer<typeof originGrant> & {
  profileId: string;
  sessionId: string;
  role: "speaker" | "listener";
  deadline: number;
  monotonicDeadline: number;
  firstSequence: number;
  nextSequence: number;
  attempts: number;
  busy: boolean;
  revoked: boolean;
};
type Turn = {
  grant: Grant;
  pressId: string;
  frames: Buffer[];
  ready: boolean;
  closed: boolean;
  grantedAt: number;
  timer: ReturnType<typeof setTimeout>;
};
type Runtime = {
  deploy: string;
  key: string;
  boot: string;
  mode: "manual" | "pilot";
  turns: Map<string, Turn>;
  grants: Map<string, Grant>;
  readiness?: { until: number; check: Promise<boolean> };
  workerStarted?: boolean;
};
// Next route bundles share the boot fence and audio in a single Railway process.
const globals = globalThis as typeof globalThis & { __erpPttFrameRelayRuntime?: Runtime };
const unavailable = () => new CommunicationHttpError("temporarily_unavailable");

function getRuntime(cleanup = false): Runtime | undefined {
  const manual = manualCommunicationModeEnabled();
  if (!pttRelayModeSelected() ||
      (!cleanup && (!communicationFeatureEnabled("ptt_live") || (manual && !communicationFeatureEnabled("ptt_replay")))) ||
      (manual && (process.env.ERP_COMM_PTT_CLEANUP_ENABLED !== "true" || process.env.ERP_COMM_PTT_RECORDING_CLEANUP_ONLY !== "true")))
    return;
  const deploy = id.safeParse(manual ? manualCommunicationDeployment()?.hostDeploymentId : process.env.RAILWAY_DEPLOYMENT_ID);
  const key = process.env.ERP_COMM_PTT_RELAY_SECRET;
  if (!deploy.success || !key || !/^[a-f0-9]{64}$/.test(key)) return;
  const mode = manual ? "manual" : "pilot";
  const existing = globals.__erpPttFrameRelayRuntime;
  if (existing?.deploy === deploy.data && existing.key === key && existing.mode === mode) return existing;
  if (existing) for (const turn of existing.turns.values()) retireTurn(existing, turn);
  const runtime: Runtime = { deploy: deploy.data, key, mode, boot: randomUUID(), turns: new Map(), grants: new Map() };
  globals.__erpPttFrameRelayRuntime = runtime;
  return runtime;
}

const cleanupClaim = z.object({
  leaseUntil: z.iso.datetime({ offset: true }), job: z.object({ objectId: id, attemptId: id }).nullable(),
});

/** One short claim at a time. A failed or interrupted cycle leaves its stage for recovery. */
export function startContinuousPttRelay(): void {
  const deployment = manualCommunicationDeployment();
  if (!deployment) return;
  const runtime = getRuntime(true);
  if (!runtime || runtime.mode !== "manual" || runtime.workerStarted) return;
  runtime.workerStarted = true;
  let registered = false;
  const run = async () => {
    if (getRuntime(true) !== runtime) return;
    let nextPoll = cleanupHoldMs;
    try {
      const db = createAdminClient();
      if (!registered) {
        const registration = await db.rpc("erp_comm_manual_deployment", {
          p_service: deployment.hostServiceId, p_environment: deployment.hostEnvironmentId, p_deployment: runtime.deploy,
        }).retry(false).abortSignal(AbortSignal.timeout(2500));
        registered = !registration.error && registration.data === true;
        if (registration.error) return;
      }
      const started = performance.now();
      const poll = randomUUID();
      const owner = { p_deployment: runtime.deploy, p_boot: runtime.boot, p_poll: poll };
      const claim = await db.rpc("erp_ptt_manual_recording_claim", owner)
        .retry(false).abortSignal(AbortSignal.timeout(2500));
      if (claim.error || claim.data === null) return;
      const { leaseUntil, job } = cleanupClaim.parse(claim.data);
      nextPoll = cleanupPollMs;
      const end = Date.parse(leaseUntil);
      const timeLeft = () => Math.floor(Math.min(end - Date.now(), started + 12000 - performance.now()));
      let healthy = true;
      if (job) {
        try {
          const time = timeLeft() - 1500;
          if (time <= 0) throw unavailable();
          const signal = AbortSignal.timeout(time);
          await deletePartialPttRecording(job.objectId, signal, () => {
            signal.throwIfAborted();
            if (timeLeft() <= 1500 || getRuntime(true) !== runtime) throw unavailable();
          });
        } catch {
          healthy = false;
        }
      }
      const ack = Math.min(1500, timeLeft());
      if (ack > 0 && getRuntime(true) === runtime) {
        await db.rpc("erp_ptt_manual_recording_finish", {
          ...owner, p_object: job?.objectId ?? null, p_attempt: job?.attemptId ?? null, p_healthy: healthy,
        }).retry(false).abortSignal(AbortSignal.timeout(ack));
      }
    } catch {
      // An unavailable database or Storage leaves the previous lease to expire.
    } finally {
      if (getRuntime(true) === runtime) setTimeout(() => void run(), nextPoll).unref();
    }
  };
  void run();
}

export async function pttRelayCapability(): Promise<typeof transport | undefined> {
  const runtime = getRuntime();
  if (!runtime) return;
  if (!runtime.readiness || performance.now() >= runtime.readiness.until) {
    const check = serviceProof("erp_ptt_relay_capability_v1", runtime, {}, transferMs).catch(() => false);
    runtime.readiness = { until: performance.now() + 5000, check };
  }
  if (await runtime.readiness.check && getRuntime() === runtime) return transport;
}

function remaining(grant: Grant) {
  return Math.min(grant.deadline - Date.now(), Math.floor(grant.monotonicDeadline - performance.now()));
}

function retireTurn(runtime: Runtime, turn: Turn) {
  turn.closed = true;
  clearTimeout(turn.timer);
  for (const frame of turn.frames) frame.fill(0);
  turn.frames.length = 0;
  if (runtime.turns.get(turn.grant.leaseId) === turn) runtime.turns.delete(turn.grant.leaseId);
}

export function pttRelayMediaReady(leaseId: string) {
  const turn = getRuntime()?.turns.get(leaseId);
  return !!turn && !turn.closed && remaining(turn.grant) > 0 && turn.frames.length > 0;
}

function ownedBy(grant: Grant, actor: CommunicationActor) {
  return grant.profileId === actor.profileId && grant.sessionId === actor.authSessionId;
}

function signature(runtime: Runtime, grant: Grant) {
  const claims = [
    transport, runtime.deploy, runtime.boot, grant.grantId, grant.leaseId, grant.channelId, grant.epoch,
    grant.role, grant.profileId, grant.sessionId, grant.membershipEpisode,
    grant.deadline, grant.attemptLimit, grant.firstSequence,
  ];
  return createHmac("sha256", Buffer.from(runtime.key, "hex")).update(JSON.stringify(claims)).digest();
}

function grantResponse(runtime: Runtime, grant: Grant) {
  return {
    granted: true as const, ticket: grant.grantId + "." + signature(runtime, grant).toString("base64url"),
    leaseId: grant.leaseId, expiresAt: new Date(grant.deadline).toISOString(),
    firstSequence: grant.firstSequence, maxFrames, maxAttempts: grant.attemptLimit, frameBytes, frameMs, transport,
  };
}

async function serviceProof(name: string, runtime: Runtime, args: Record<string, unknown>, ms: number) {
  if (getRuntime() !== runtime || ms < 1) return false;
  const { data, error } = await createAdminClient().rpc(name, {
    ...args, p_deployment: runtime.deploy, p_boot: runtime.boot,
  }).retry(false).abortSignal(AbortSignal.timeout(ms));
  if (error) throw unavailable();
  return data === true;
}

function proofArgs(grant: Grant) {
  return { p_grant: grant.grantId, p_actor: grant.profileId, p_session: grant.sessionId };
}

async function authorizeFrame(runtime: Runtime, grant: Grant, bearer: string, ms: number) {
  if (ms < 1) throw unavailable();
  // PostgREST verifies the JWT and SQL derives the actor from that verified context.
  // The private frame key binds this request to the host's already counted attempt.
  const { data, error } = await createMobileSupabaseClient(bearer).rpc("erp_ptt_relay_authorize_frame_v1", {
    p_grant: grant.grantId, p_deployment: runtime.deploy, p_boot: runtime.boot, p_frame_key: grant.frameAuthKey,
  }).retry(false).abortSignal(AbortSignal.timeout(ms));
  if (error) rpcFailure(error);
  return data === true;
}

type RelayScope = { channelId: string; epoch: string; leaseId: string };

function recordingSource({ channelId, epoch, leaseId }: RelayScope) {
  return { channelId, epoch, recordingId: leaseId };
}

function writeWave(frames: Buffer[]) {
  const size = frames.length * frameBytes;
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + size, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(size, 40);
  return Buffer.concat([header, ...frames], 44 + size);
}

async function finalizeRelayRecording(runtime: Runtime, turn: Turn, actor: CommunicationActor) {
  const grant = turn.grant;
  const frames = turn.frames.length;
  const time = () => remaining(grant) + (runtime.mode === "manual" ? releaseGraceMs : 0);
  if (frames < (runtime.mode === "manual" ? 1 : 4) || time() <= 0) return "none";
  const bytes = writeWave(turn.frames);
  try {
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (!await serviceProof("erp_ptt_relay_seal_v1", runtime, {
      ...proofArgs(grant), p_frames: frames, p_sha256: hash,
    }, Math.min(transferMs, time()))) throw unavailable();
    if (time() <= 0 || turn.frames.length !== frames) throw unavailable();
    const request = new Request("https://relay.invalid/ptt/recording", {
      method: "POST", body: new Uint8Array(bytes), headers: {
        "Content-Type": "audio/wav", "Content-Length": String(bytes.length),
        "X-PTT-Channel": grant.channelId, "X-PTT-Epoch": grant.epoch, "X-PTT-SHA256": hash,
      },
    });
    const stored = await uploadPttRecording(request, grant.leaseId, actor);
    if (!stored.ok || !sentRecording.safeParse(await stored.json()).success) throw unavailable();
    return "sent";
  } catch {
    return "unavailable";
  } finally {
    bytes.fill(0);
  }
}

function releaseSource(source: RelayScope) {
  return userRpc("erp_ptt_v1", { p_request: { op: "ptt.release", args: source } });
}

async function releaseTurn(args: z.infer<typeof release>, actor: CommunicationActor) {
  const { complete, ...source } = args;
  const runtime = globals.__erpPttFrameRelayRuntime;
  const turn = runtime?.turns.get(source.leaseId);
  if (turn && (!ownedBy(turn.grant, actor) || turn.grant.channelId !== source.channelId || turn.grant.epoch !== source.epoch))
    throw new CommunicationHttpError("permission_denied");
  if (turn?.closed) return { released: false, endReason: null, recording: "none" as const };
  if (turn) turn.closed = true;
  try {
    const result = sourceRelease.parse(await releaseSource(source));
    const closedNormally = (result.released && result.endReason === "released") ||
      (runtime?.mode === "manual" && result.endReason === "expired");
    const recording = runtime && turn && complete && closedNormally ?
      await finalizeRelayRecording(runtime, turn, actor) : "none";
    return { ...result, recording };
  } finally {
    if (runtime && turn) retireTurn(runtime, turn);
  }
}

export async function dispatchPttRelayControl(command: CommunicationCommand, actor: CommunicationActor) {
  if (command.op === "ptt.relay.release") {
    const parsed = release.safeParse(command.args);
    if (!parsed.success) throw new CommunicationHttpError("invalid_request");
    return releaseTurn(parsed.data, actor);
  }
  const speaker = command.op === "ptt.relay.press";
  if (!speaker && command.op !== "ptt.relay.listen") throw new CommunicationHttpError("invalid_request");
  const parsed = (speaker ? press : listen).safeParse(command.args);
  if (!parsed.success) throw new CommunicationHttpError("invalid_request");
  const runtime = getRuntime();
  if (!runtime || !await pttRelayCapability() || getRuntime() !== runtime) throw unavailable();
  const args = parsed.data;
  const current = "leaseId" in args ? runtime.turns.get(args.leaseId) : undefined;
  if (!speaker && (!current || !pttRelayMediaReady(current.grant.leaseId))) return { granted: false as const, reason: "ended" as const };
  for (const [key, grant] of runtime.grants) if (remaining(grant) <= 0) runtime.grants.delete(key);
  if (runtime.grants.size >= maxGrants || (speaker && runtime.turns.size >= maxTurns)) throw unavailable();
  const boundCommand = { op: command.op, args: { ...args, deploymentId: runtime.deploy, bootId: runtime.boot } };
  const permit = await admitOperation(actor, "ptt_live", undefined, true, boundCommand);
  const result = z.union([originGrant, rejectedGrant]).parse(await userRpc("erp_ptt_relay_grant_v1", {
    p_request: boundCommand, p_permit: permit.permitId,
  }));
  if (!result.granted) return result;
  if (getRuntime() !== runtime || args.epoch !== result.epoch || args.channelId !== result.channelId ||
      ("leaseId" in args && args.leaseId !== result.leaseId)) throw unavailable();
  const deadline = Math.min(Date.parse(result.expiresAt), Date.parse(result.admissionEndsAt), permit.expiresAt.getTime() - transferMs);
  const prior = runtime.grants.get(result.grantId);
  if (prior) {
    const turn = runtime.turns.get(prior.leaseId);
    if (!turn?.ready || turn.closed || prior.revoked || remaining(prior) <= 0 || !ownedBy(prior, actor) ||
        prior.role !== (speaker ? "speaker" : "listener") || prior.leaseId !== result.leaseId ||
        prior.membershipEpisode !== result.membershipEpisode || (speaker && "pressId" in args && turn.pressId !== args.pressId))
      return { granted: false as const, reason: "ended" as const };
    return grantResponse(runtime, prior);
  }
  const firstSequence = current ? current.frames.length - 1 : 0;
  if (deadline <= Date.now() || firstSequence < 0 || firstSequence >= maxFrames || runtime.grants.size >= maxGrants)
    throw unavailable();
  const grant: Grant = {
    ...result, profileId: actor.profileId, sessionId: actor.authSessionId, role: speaker ? "speaker" : "listener",
    deadline, monotonicDeadline: performance.now() + (deadline - Date.now()), firstSequence, nextSequence: firstSequence,
    attempts: 0, busy: false, revoked: false,
  };
  if ("pressId" in args) {
    if (runtime.turns.size >= maxTurns || runtime.turns.has(grant.leaseId)) throw unavailable();
    const turn: Turn = {
      grant, pressId: args.pressId, frames: [], ready: false, closed: false, grantedAt: performance.now(),
      timer: setTimeout(() => retireTurn(runtime, turn), remaining(grant) + (runtime.mode === "manual" ? releaseGraceMs : 0)),
    };
    turn.timer.unref();
    runtime.turns.set(grant.leaseId, turn);
    runtime.grants.set(grant.grantId, grant);
    try {
      const ready = await dispatchPttRecording({ op: "pttRecording.preflight", args: recordingSource(grant) }, actor);
      if (!z.object({ state: z.literal("ready") }).safeParse(ready).success ||
          remaining(grant) <= 0 || turn.closed || getRuntime() !== runtime) throw unavailable();
      turn.ready = true;
    } catch (error) {
      retireTurn(runtime, turn);
      await releaseSource({ channelId: grant.channelId, epoch: grant.epoch, leaseId: grant.leaseId }).catch(() => undefined);
      throw error;
    }
  } else {
    if (!current || !pttRelayMediaReady(grant.leaseId) || current !== runtime.turns.get(grant.leaseId)) throw unavailable();
    runtime.grants.set(grant.grantId, grant);
  }
  return grantResponse(runtime, grant);
}

function empty(status: number) {
  return new Response(null, { status, headers: frameHeaders });
}

function sequenceAllowed(grant: Grant, sequence: number) {
  return sequence === grant.nextSequence || (sequence >= grant.firstSequence && sequence === grant.nextSequence - 1);
}

export async function pttRelayFrameRoute(request: Request, params: { leaseId: string; sequence: string }): Promise<Response> {
  const writing = request.method === "PUT";
  if (!writing && request.method !== "GET") return empty(405);
  const authorization = request.headers.get("authorization");
  const bearer = authorization && authorization.length <= 8192 && /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization)?.[1];
  if (!bearer) return empty(401);
  if (hasErpSessionCookie(request) || request.headers.has("origin") || request.headers.has("sec-fetch-mode")) return empty(403);
  if (!id.safeParse(params.leaseId).success || !/^(0|[1-9]\d{0,2})$/.test(params.sequence) ||
      new URL(request.url).search || request.headers.has("range")) return empty(400);
  const sequence = Number(params.sequence);
  if (sequence >= maxFrames) return empty(400);
  if (writing && (request.headers.get("content-type") !== "application/octet-stream" ||
      request.headers.get("content-length") !== String(frameBytes) || request.headers.has("content-encoding") ||
      request.headers.has("transfer-encoding"))) return empty(400);
  const token = request.headers.get("x-ptt-relay-ticket");
  if (!token || token.length !== 80 || token[36] !== "." || !/^[\w-]{43}$/.test(token.slice(37))) return empty(403);
  const runtime = getRuntime();
  const grant = runtime?.grants.get(token.slice(0, 36));
  if (!runtime || !grant) return empty(410);
  const actualSignature = Buffer.from(token.slice(37), "base64url");
  const expectedSignature = signature(runtime, grant);
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature) ||
      grant.leaseId !== params.leaseId || grant.role !== (writing ? "speaker" : "listener")) return empty(403);
  const turn = runtime.turns.get(grant.leaseId);
  const transferDeadline = performance.now() + transferMs;
  const alive = () => getRuntime() === runtime && !!turn?.ready && runtime.turns.get(grant.leaseId) === turn &&
    !turn.closed && !grant.revoked && remaining(grant) > 0 && remaining(turn.grant) > 0;
  if (!turn || !alive() || grant.attempts >= grant.attemptLimit) return empty(410);
  grant.attempts++;
  if (grant.busy || !sequenceAllowed(grant, sequence)) return empty(409);
  grant.busy = true;
  const time = () => Math.min(remaining(grant), remaining(turn.grant), Math.floor(transferDeadline - performance.now()));
  try {
    // Continuous turns authenticate after the fixed-size body arrives so a slow
    // sender cannot carry a stale authorization through the upload.
    const pendingFrame = writing && runtime.mode === "manual" ? await boundedBytes(request.body, frameBytes, time()) : undefined;
    if (!alive() || time() <= 0) return empty(410);
    const access = await authorizeFrame(runtime, grant, bearer, time());
    if (!alive() || time() <= 0) return empty(410);
    if (!access) {
      grant.revoked = true;
      if (writing) retireTurn(runtime, turn);
      return empty(403);
    }
    if (!writing) {
      const frame = turn.frames[sequence];
      if (!frame) return empty(204);
      if (sequence === grant.nextSequence) grant.nextSequence++;
      return new Response(new Uint8Array(frame), { headers: {
        ...frameHeaders, "Content-Type": "application/octet-stream", "Content-Length": String(frameBytes),
        "Cache-Control": "private, no-store, no-transform",
      } });
    }
    const bytes = pendingFrame ?? await boundedBytes(request.body, frameBytes, time());
    if (!alive() || time() <= 0) return empty(410);
    if (bytes.length !== frameBytes) return empty(400);
    if (sequence < grant.nextSequence) return empty(bytes.equals(turn.frames[sequence]) ? 204 : 409);
    if (runtime.mode === "manual" && sequence * frameMs > performance.now() - turn.grantedAt) return empty(409);
    if (sequence === 0 && !await serviceProof("erp_ptt_relay_publish_v1", runtime, proofArgs(grant), time())) return empty(403);
    if (!alive() || time() <= 0) return empty(410);
    turn.frames.push(bytes);
    grant.nextSequence++;
    return empty(204);
  } catch (error) {
    if (!alive() || time() <= 0) return empty(410);
    return empty(error instanceof CommunicationHttpError ? error.status : 503);
  } finally {
    grant.busy = false;
  }
}
