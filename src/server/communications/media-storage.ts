import "server-only";
import { createClient } from "@supabase/supabase-js";
import { getAdminConfig } from "@/lib/config/server-features";
import { jobScopedFetch } from "@/lib/dms/ai-jobs/claim-scope";
import { performanceFetch } from "@/lib/performance/trace";
import { boundedBytes, CommunicationHttpError } from "./http";

export function remainingMediaTime(expiresAt: number) {
  const remaining = expiresAt - Date.now();
  if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new CommunicationHttpError("temporarily_unavailable");
  return remaining;
}

export async function boundedMediaBytes(stream: ReadableStream<Uint8Array> | null, maximum: number, expiresAt: number) {
  let remaining: number;
  try { remaining = remainingMediaTime(expiresAt); }
  catch (error) {
    void stream?.cancel().catch(() => {});
    throw error;
  }
  const bytes = await boundedBytes(stream, maximum, remaining);
  remainingMediaTime(expiresAt);
  return bytes;
}

/** Isolated Storage transport with one provider request per SDK call. */
export function boundedChatStorage(expiresAtOrSignal: number | AbortSignal, assertDeadline?: () => void) {
  const {url,serviceKey}=getAdminConfig();
  const scoped=jobScopedFetch(performanceFetch);
  const fetchBound:typeof fetch=(input,init)=>{
    assertDeadline?.();
    const signal = typeof expiresAtOrSignal === "number" ? AbortSignal.timeout(remainingMediaTime(expiresAtOrSignal)) : expiresAtOrSignal;
    const inherited=init?.signal ?? (input instanceof Request ? input.signal : null);
    const combined=inherited ? AbortSignal.any([inherited,signal]) : signal;
    combined.throwIfAborted();
    return scoped(input,{...init,signal:combined,redirect:"error"});
  };
  return createClient(url,serviceKey,{global:{fetch:fetchBound},auth:{persistSession:false,autoRefreshToken:false}}).storage;
}
