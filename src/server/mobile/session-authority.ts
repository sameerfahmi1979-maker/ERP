import "server-only";
import { terminalAuthReason } from "@/lib/auth/session-errors";
import { canUseApplication, getAuthContext } from "@/lib/rbac/check";

const failures = {
  authentication_required: [401, "Sign in with your ERP account."],
  session_revoked: [401, "Your ERP session ended. Sign in again."],
  account_restricted: [403, "ERP access is unavailable. Check your account or complete the required password change on the ERP website."],
  session_unavailable: [503, "The ERP could not verify your session. Retry the connection."],
} as const;

export class MobileSessionError extends Error {
  readonly status: number;

  constructor(readonly code: keyof typeof failures) {
    const [status, message] = failures[code];
    super(message);
    this.status = status;
  }

  response(headers: HeadersInit, nested = false, uncertain?: { operationId?: string }) {
    const responseHeaders = new Headers(headers);
    responseHeaders.set("X-ERP-Session-Outcome", this.code);
    const error = nested ? { error: { code: this.code, message: this.message } } : { code: this.code, error: this.message };
    return Response.json({ success: false, ...error, ...(uncertain ? { uncertain: true, ...uncertain } : {}) }, { status: this.status, headers: responseHeaders });
  }
}

export async function requireMobileAuthContext() {
  try {
    const context = await getAuthContext({
      onSessionFailure(stage, error, valid) {
        if (stage === "session") {
          throw new MobileSessionError(!error && valid === false ? "session_revoked" : "session_unavailable");
        }
        const reason = terminalAuthReason(error, true);
        if (reason === "revoked_session") throw new MobileSessionError("session_revoked");
        throw new MobileSessionError(reason ? "authentication_required" : "session_unavailable");
      },
    });
    if (!context.profile) throw new MobileSessionError(context.email ? "account_restricted" : "authentication_required");
    if (context.accountStatus === "none") throw new MobileSessionError("session_unavailable");
    if (!canUseApplication(context)) throw new MobileSessionError("account_restricted");
    return { ...context, profile: context.profile };
  } catch (error) {
    if (error instanceof MobileSessionError) throw error;
    throw new MobileSessionError("session_unavailable");
  }
}
