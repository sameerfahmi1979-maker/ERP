import "server-only";
import { randomUUID } from "node:crypto";
import { boundedQuery } from "@/lib/email/queue/runtime-limits";
import { createAdminClient } from "@/lib/supabase/admin";
import { z } from "zod";
import type { CommunicationCommand } from "./contracts";
import type { CommunicationActor } from "./access";
import { continuousPushReady } from "./continuous-notification-worker";
import { admitOperation, CommunicationHttpError, rpcFailure, userRpc } from "./http";
import { controlPushConfigured, pushConfigured } from "./notifications-provider";
import { manualCommunicationDeployment } from "./providers/config";

const mutation = { clientMutationId: z.uuid() };
const event = { eventId: z.uuid() };
const categories = ["groups","direct","mentions","erp","intake","leaveStart","timesheet","ptt","sos","budget","moderation","textPreview","label","vibrate","sound","offline"] as const;
const listFields=z.strictObject({filter:z.enum(["all","messages","erp"]).optional(),cursor:z.string().regex(/^[1-9][0-9]{0,18}$/).optional(),limit:z.number().int().min(1).max(80).optional()});
const commands = {
  "notifications.controlInbox": z.strictObject({cursor:z.string().regex(/^[1-9][0-9]{0,18}$/).optional()}),
  "notifications.controlResolve": z.strictObject(event),
  "notifications.controlMarkRead": z.strictObject({...event,...mutation}),
  "notifications.status": z.strictObject({}),
  "notifications.list":listFields,
  "notifications.webList":listFields,
  "notifications.webResolve":z.strictObject(event),
  "notifications.webMarkRead":z.strictObject({...event,...mutation}),
  "notifications.preview": z.strictObject({ ...event, installation:z.uuid() }),
  "notifications.resolve": z.strictObject(event),
  "notifications.reply": z.strictObject({...event,...mutation,body:z.string().trim().min(1).max(4096)}),
  "notifications.markRead": z.strictObject({...event,...mutation}),
  "notifications.preferences": z.strictObject({}),
  "notifications.setPreferences": z.strictObject({...mutation,settings:z.partialRecord(z.enum(categories),z.boolean())}),
  "notifications.registerDevice": z.strictObject({...mutation,installation:z.uuid(),token:z.string().min(32).max(4096).regex(/^[\w:.%-]+$/)}),
  "notifications.unregisterDevice": z.strictObject({...mutation,installation:z.uuid()}),
};
const ownerDevicePermit = z.object({ ok: z.literal(true), permitId: z.uuid() });

function ownerDeviceBinding(actor: CommunicationActor, native: boolean) {
  if (!native || !controlPushConfigured()) return null;
  const deployment = z.uuid().safeParse(process.env.RAILWAY_DEPLOYMENT_ID);
  if (!deployment.success) return null;

  return {
    p_profile: actor.profileId,
    p_session: actor.authSessionId,
    p_deployment: deployment.data,
  };
}

type OwnerDeviceBinding = NonNullable<ReturnType<typeof ownerDeviceBinding>>;

async function ownerDeviceReady(binding: OwnerDeviceBinding | null) {
  if (!binding) return false;
  try {
    const { data, error } = await boundedQuery(createAdminClient().rpc("erp_notification_owner_device_ready", binding));
    return !error && data === true;
  } catch {
    return false;
  }
}

async function registerOwnerDevice(args: CommunicationCommand["args"], binding: OwnerDeviceBinding | null) {
  if (!binding) throw new CommunicationHttpError("temporarily_unavailable");

  // Keep this internal operation identical in the funded reserve and the user-scoped consume.
  const request = { op: "notifications.registerOwnerDevice", args };
  const { data, error } = await boundedQuery(createAdminClient().rpc("erp_notification_owner_device_reserve", {
    ...binding,
    p_request: request,
  }));
  const permit = ownerDevicePermit.safeParse(data);
  if (error || !permit.success) throw new CommunicationHttpError("temporarily_unavailable");

  return userRpc("erp_notification_center", { p_request: request, p_permit: permit.data.permitId });
}

export async function dispatchNotifications(command: CommunicationCommand, actor: CommunicationActor, native=false) {
  if (!Object.hasOwn(commands,command.op)) throw new CommunicationHttpError("invalid_request");
  const fields = commands[command.op as keyof typeof commands].safeParse(command.args);
  if (!fields.success) throw new CommunicationHttpError("invalid_request");
  const manual = process.env.ERP_COMM_MANUAL_COST_ENABLED === "true";
  if (command.op === "notifications.status") {
    return {
      pushConfigured: manual ? await continuousPushReady() : pushConfigured() || await ownerDeviceReady(ownerDeviceBinding(actor, native)),
      requiresDevicePermission: true,
    };
  }
  if (command.op.startsWith("notifications.control")) {
    const args=fields.data as {eventId?:string;cursor?:string};
    const op=command.op==="notifications.controlInbox"?"list":command.op==="notifications.controlResolve"?"resolve":"markRead";
    const scope={p_kind:op,p_native:native,p_event:args.eventId??null,p_cursor:args.cursor??null,
      p_profile:actor.profileId,p_session:actor.authSessionId};
    const deployment=manualCommunicationDeployment();
    if (manual && !deployment) throw new CommunicationHttpError("temporarily_unavailable");
    const client=createAdminClient();
    const {data,error}= deployment
      ? await boundedQuery(client.rpc("erp_notification_continuous_control_read",{...scope,p_deployment:deployment.hostDeploymentId}))
      : await client.rpc("erp_notification_control_read",{...scope,p_request:randomUUID()});
    if(error) rpcFailure(error);
    return data;
  }
  if (manual && command.op === "notifications.unregisterDevice") {
    const deployment=manualCommunicationDeployment();
    if (!deployment) throw new CommunicationHttpError("temporarily_unavailable");
    const {data,error}=await boundedQuery(createAdminClient().rpc("erp_notification_continuous_unregister",{
      p_args:fields.data,p_profile:actor.profileId,p_session:actor.authSessionId,p_deployment:deployment.hostDeploymentId,
    }));
    if (error) rpcFailure(error);
    return data;
  }
  const registering = command.op === "notifications.registerDevice";
  if (registering) {
    if (manual && !await continuousPushReady()) throw new CommunicationHttpError("temporarily_unavailable");
    if (!manual && !pushConfigured()) return registerOwnerDevice(fields.data, ownerDeviceBinding(actor, native));
  }
  const webOps:Record<string,string>={"notifications.list":"notifications.webList","notifications.resolve":"notifications.webResolve","notifications.markRead":"notifications.webMarkRead"};
  const request = {op:(!native && webOps[command.op]) || command.op,args:fields.data};
  const permit = await admitOperation(actor,registering ? "push" : "chat",undefined,false,request);
  const result=await userRpc("erp_notification_center",{p_request:request,p_permit:permit.permitId});
  if (!native || command.op!=="notifications.resolve") return result;
  // The RPC has already verified this event, the underlying record, caller
  // and assignment. Resolve only the corresponding personal web-bell row,
  // never a client-provided notification id or action URL.
  const eventRow=z.object({
    eventId:z.uuid(), kind:z.string(), id:z.string().optional(),
    erpNotificationId:z.string().optional(),
  }).passthrough().safeParse(result);
  if(!eventRow.success || eventRow.data.eventId!==command.args.eventId)return result;
  const current=eventRow.data;
  const id=current.kind==="erp"?current.id:current.erpNotificationId;
  if(!id || !/^[1-9][0-9]*$/.test(id))return result;
  const {noticeForEvent}=await import("@/server/mobile/v3-activity");
  // A linked HR event can carry a bell id but no route. Preserve any
  // destination already authorized by the RPC, including document evidence.
  const resolveTarget=current.kind!=="erp" && !current.path && !current.documentId;
  const notice=await noticeForEvent(Number(actor.profileId),Number(id),resolveTarget);
  if(!notice)throw new CommunicationHttpError("unavailable");
  return {...current,...(resolveTarget && notice.path ? {path:notice.path}:{}),
    title:notice.title,summary:notice.summary,sender:notice.sender,
    reference:notice.reference,read:notice.read||current.read===true};
}
