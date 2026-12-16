import { isAuthSessionMissingError } from "@supabase/supabase-js";

export type TerminalAuthReason = "missing_session" | "invalid_session" | "revoked_session";

const revokedAuthCodes = new Set([
  "session_not_found", "session_expired", "refresh_token_not_found",
  "refresh_token_already_used", "user_not_found", "user_banned",
]);
const invalidAuthCodes = new Set(["bad_jwt", "invalid_jwt", "no_authorization"]);

export function isSessionAuthErrorCode(code: string): boolean {
  return revokedAuthCodes.has(code) || invalidAuthCodes.has(code);
}

export function terminalAuthReason(error: unknown, hasMobileBearer = false): TerminalAuthReason | null {
  // Auth JS also maps session_not_found to its missing-session class. An
  // explicit mobile bearer establishes that a session was presented.
  if (isAuthSessionMissingError(error)) return hasMobileBearer ? "revoked_session" : "missing_session";
  if (!error || typeof error !== "object") return null;
  if ("status" in error && typeof error.status === "number" && (error.status === 0 || error.status === 429 || error.status >= 500)) return null;
  if (!("code" in error) || typeof error.code !== "string") return null;
  if (revokedAuthCodes.has(error.code)) return "revoked_session";
  return invalidAuthCodes.has(error.code) ? "invalid_session" : null;
}

export function isTerminalAuthSessionError(error: unknown): boolean {
  return terminalAuthReason(error) !== null;
}
