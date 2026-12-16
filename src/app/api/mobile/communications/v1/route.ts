import { commandEnvelope } from "@/server/communications/contracts";
import { communicationProfile } from "@/server/communications/profile";
import { dispatchChat } from "@/server/communications/chat";
import { dispatchBudget } from "@/server/communications/budget";
import { communicationJson, communicationRoute, checkWebSession, CommunicationHttpError, MAX_CHAT_RESPONSE_BYTES, requireMobileCommunication, readCommunicationJson } from "@/server/communications/http";
import { pttRelayModeSelected } from "@/server/communications/providers/config";

// Channel setup shares the native actor, transaction, quota and SQL permission
// checks. It never exposes live audio, replay or SOS to the web session.
const webChannelCommands = new Set([
  "ptt.channels", "ptt.members", "ptt.request", "ptt.manage", "ptt.reopenReview",
  "ptt.creatorGrant", "ptt.creatorStatus", "ptt.channelCreate",
]);

const handsetRecordingCommands = new Set([
  "pttRecording.preflight", "pttRecording.prepare", "pttRecording.fail", "pttRecording.liveAuthorize",
]);

export const runtime = "nodejs";
export function POST(request: Request) {
  return communicationRoute(request,async actor=>{
    const input=commandEnvelope.safeParse(await readCommunicationJson(request));
    if (!input.success) throw new CommunicationHttpError("invalid_request");
    const command=input.data;
    if (command.op==="communications.profile") return communicationJson(await communicationProfile(command.args,actor,request));
    checkWebSession(request,actor,true);
    if (command.op.startsWith("chat.")) return communicationJson(await dispatchChat(command,actor), MAX_CHAT_RESPONSE_BYTES);
    if (command.op.startsWith("pttRecording.")) {
      requireMobileCommunication(request);
      if (pttRelayModeSelected() && handsetRecordingCommands.has(command.op))
        throw new CommunicationHttpError("temporarily_unavailable");
      const {dispatchPttRecording}=await import("@/server/communications/ptt-recordings");
      return communicationJson(await dispatchPttRecording(command,actor));
    }
    if (command.op.startsWith("ptt.relay.")) {
      requireMobileCommunication(request);
      const { dispatchPttRelayControl }=await import("@/server/communications/ptt-relay");
      return communicationJson(await dispatchPttRelayControl(command,actor));
    }
    if (command.op.startsWith("ptt.")) {
      if (request.headers.has("authorization")) {
        requireMobileCommunication(request);
      } else {
        // A same-origin ERP cookie and a matching session tag have already been verified.
        if (!webChannelCommands.has(command.op) ||
            (command.op.startsWith("ptt.creator") && !actor.isGlobalSystemAdmin))
          throw new CommunicationHttpError("permission_denied");
      }
      const { dispatchPtt }=await import("@/server/communications/ptt");
      return communicationJson(await dispatchPtt(command,actor));
    }
    if (command.op.startsWith("notifications.")) {
      const native=request.headers.has("authorization");
      if (native || ["notifications.registerDevice","notifications.unregisterDevice","notifications.preview"].includes(command.op)) requireMobileCommunication(request);
      const {dispatchNotifications}=await import("@/server/communications/notifications");
      return communicationJson(await dispatchNotifications(command,actor,native));
    }
    if (command.op.startsWith("sos.")) {
      requireMobileCommunication(request);
      const {dispatchSos}=await import("@/server/communications/sos");
      return communicationJson(await dispatchSos(command,actor));
    }
    if (command.op.startsWith("policy.")) {
      const {dispatchPolicy}=await import("@/server/communications/policy");
      return communicationJson(await dispatchPolicy(command,actor));
    }
    if (command.op.startsWith("budget.")) return communicationJson(await dispatchBudget(command,actor));
    throw new CommunicationHttpError("invalid_request");
  },"optional");
}
