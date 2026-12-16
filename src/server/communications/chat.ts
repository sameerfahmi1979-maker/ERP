import "server-only";
import { z } from "zod";
import type { CommunicationActor } from "./access";
import { readCommunicationDirectory, readLinkedCommunicationIdentity } from "./access";
import { chatOperations, decimal, id, MAX_CHAT_FILE_BYTES, type CommunicationCommand } from "./contracts";
import { admitOperation, CommunicationHttpError, paidChatRpc, userRpc } from "./http";
import { chatParticipantProjection, chatSyncProjection } from "./chat-summary";
import { chatPilotRefreshConfigured } from "./providers/config";

const refreshRevision = { version: z.literal(1), conversationId: id, changeSeq: decimal };
const refreshResult = z.discriminatedUnion("changed", [
  z.strictObject({ ...refreshRevision, changed: z.literal(false) }),
  z.strictObject({
    ...refreshRevision, changed: z.literal(true),
    messages: z.strictObject({
      items: z.array(z.record(z.string(), z.unknown())).max(12),
      nextCursor: decimal.nullable(),
    }),
  }),
]);

async function refreshChatPilot(input: Record<string, unknown>, actor: CommunicationActor) {
  const args = chatOperations["chat.refresh"].safeParse(input);
  if (!args.success) throw new CommunicationHttpError("invalid_request");
  if (!chatPilotRefreshConfigured()) throw new CommunicationHttpError("temporarily_unavailable");
  const command = { op: "chat.refresh", args: args.data };
  const permit = await admitOperation(actor, "chat", undefined, false, command);
  const reply = refreshResult.safeParse(await userRpc("erp_chat_refresh_v1", {
    p_request: { ...command, _budgetPermitId: permit.permitId },
  }));
  if (!reply.success || reply.data.conversationId !== args.data.conversationId.toLowerCase())
    throw new CommunicationHttpError("temporarily_unavailable");
  const actual = BigInt(reply.data.changeSeq);
  const known = BigInt(args.data.afterChangeSeq);
  if (reply.data.changed ? actual <= known : actual !== known) throw new CommunicationHttpError("temporarily_unavailable");
  return reply.data;
}

export async function dispatchChat(command: CommunicationCommand, actor: CommunicationActor) {
  if (command.op === "chat.refresh") return refreshChatPilot(command.args, actor);
  if (!Object.hasOwn(chatOperations, command.op)) throw new CommunicationHttpError("invalid_request");
  if (command.op === "chat.uploadBegin" && typeof command.args.byteLength === "number" && command.args.byteLength > MAX_CHAT_FILE_BYTES)
    throw new CommunicationHttpError("size_limit");
  const schema = chatOperations[command.op as keyof typeof chatOperations];
  const parsed = schema.safeParse(command.args);
  if (!parsed.success) throw new CommunicationHttpError("invalid_request");
  const args = parsed.data;
  const maintenance = command.op === "chat.historyCapacity" || command.op === "chat.scopeReconcile";
  if (maintenance && !actor.isGlobalSystemAdmin) throw new CommunicationHttpError("permission_denied");
  const realtime = command.op === "chat.pulse" || command.op === "chat.activity";
  if (realtime && chatPilotRefreshConfigured()) throw new CommunicationHttpError("temporarily_unavailable");
  const retained = maintenance || !realtime && "clientMutationId" in args;

  if (command.op === "chat.directory") return readCommunicationDirectory(chatOperations["chat.directory"].parse(args),actor);
  if (command.op === "chat.linkedIdentity") {
    const { employeeId } = chatOperations["chat.linkedIdentity"].parse(args);
    return readLinkedCommunicationIdentity(employeeId,actor);
  }
  const feature = realtime ? "realtime" : command.op.startsWith("chat.upload") ? "media_upload" : "chat";
  const result = await paidChatRpc(actor, feature, command.op, args, retained);
  if (command.op === "chat.sync" && !chatSyncProjection.safeParse(result).success ||
      command.op === "chat.conversation" && "mode" in args && args.mode === "participant" &&
      !chatParticipantProjection.safeParse(result).success)
    throw new CommunicationHttpError("temporarily_unavailable");
  return result;
}
