import "server-only";
import { z } from "zod";
import type { AuthContext } from "@/lib/rbac/check";
import { canUseApplication } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";
import { changePersonalNotification } from "@/server/notification-personal-state";
import { readUnreadNotificationCount } from "@/server/reads/notifications";
import type { WorkItem } from "./v3-contract";

const positive = z.number().int().positive().refine(Number.isSafeInteger);
const row = z.object({
  id: positive, notification_code: z.string().nullable(),
  source_module: z.string(), notification_type: z.string(), severity: z.string(),
  title: z.string(), message: z.string(), status: z.enum(["read","unread"]),
  created_at: z.string(), updated_at: z.string().nullable(), scheduled_for: z.string(),
  recipient_user_id: positive, channel_in_app: z.literal(true), deleted_at: z.null(),
  created_by: positive.nullish(), source_entity_type:z.string().nullish(), source_entity_id:positive.nullish(),
});
const fields = "id,notification_code,source_module,notification_type,severity,title,message,status,created_at,updated_at,scheduled_for,recipient_user_id,channel_in_app,deleted_at,source_entity_type,source_entity_id,created_by";
const clean = (s: string, limit: number) => Array.from(s.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu," ").trim()).slice(0,limit).join("");

// Older F10 rows use a fixed generic title and never include protected source
// text. Use their event code for a plain label and keep the same privacy rule.
const earlierEvents = new Map([
  ["approval_submitted","Document submitted for approval"],
  ["approval_approved","Document approval recorded"],
  ["approval_rejected","Document approval rejected"],
  ["approval_withdrawn","Document approval withdrawn"],
  ["dms_review_queue_assigned","Document review assigned"],
  ["dms_review_queue_critical_item","Urgent document review"],
  ["template_submitted_for_review","Report template submitted for review"],
]);

// Use the same personal audience, session-bound RLS and due-date boundary as
// the ERP bell. Never project email, routing metadata or unverified links.
async function personalRows(profileId: number) {
  const db = await createClient();
  const now = new Date().toISOString();
  const query = db.from("erp_notifications").select(fields)
    .eq("recipient_user_id", profileId).eq("channel_in_app", true).is("deleted_at",null)
    .in("status", ["unread","read"]).lte("scheduled_for", now);
  // Fetch only the visible labels, in batches under the same signed-in client.
  // A stale or hidden label must never cause a service-role lookup or expose an id.
  async function labels(table:"user_profiles"|"dms_documents",ids:number[]) {
    const values=new Map<number,string>();
    if(!ids.length)return values;
    try {
      const key=table==="user_profiles"?"full_name":"document_no";
      const names=db.from(table).select("id,"+key).in("id",ids);
      if(table==="dms_documents")names.is("deleted_at",null);
      const {data,error}=await names.abortSignal(AbortSignal.timeout(1200)).range(0,ids.length-1);
      if(!error && Array.isArray(data))for(const value of data as unknown as Record<string,unknown>[]) {
        const label=value[key];
        if(typeof value.id==="number" && ids.includes(value.id) && typeof label==="string" && !label.includes("@"))
          values.set(value.id,clean(label,100));
      }
    } catch { /* Optional labels. The original ERP message is still available. */ }
    return values;
  }
  async function project(rows:unknown[]) {
    const parsed=rows.map(value=>row.parse(value));
    if(parsed.some(n=>n.recipient_user_id!==profileId || !(Date.parse(n.scheduled_for)<=Date.parse(now))))
      throw Error("Notification identity unavailable");
    const [actors,documents]=await Promise.all([
      labels("user_profiles",[...new Set(parsed.flatMap(n=>n.created_by?[n.created_by]:[]))]),
      labels("dms_documents",[...new Set(parsed.flatMap(n=>n.source_entity_type==="dms_documents"&&n.source_entity_id?[n.source_entity_id]:[]))]),
    ]);
    return parsed.map(n=>{
      const sender=actors.get(n.created_by??0)??"";
      const number=n.source_entity_type==="dms_documents"?documents.get(n.source_entity_id??0):null;
      const code=n.notification_code??"";
      const reference=number || (/^F10_EVENT_/i.test(code)?"":clean(code,100));
      const area=clean(n.source_module,60);
      const legacy=n.title==="ERP task updated" && n.message.startsWith("A task may need your attention.");
      const title=legacy?earlierEvents.get(n.notification_type)??(area+" update"):clean(n.title,180);
      const detail=[sender,reference].filter(Boolean).join(" · ");
      const summary=legacy?(detail||"Open the record to review the update."):clean(n.message,2000);
      return {
        notificationId:n.id, title, summary, sender, reference, category:clean(n.notification_type,100),
        area, priority:n.severity, read:n.status==="read",
        createdAt:n.created_at, revision:n.updated_at??n.created_at,
      };
    });
  }
  // Do not return a PostgREST thenable from an async function on its own.
  return {query,project};
}

async function lookup(profileId:number,id:number) {
  if(!positive.safeParse(profileId).success || !positive.safeParse(id).success)return null;
  const {query,project}=await personalRows(profileId);
  const {data,error}=await query.eq("id",id).maybeSingle();
  if(error)throw Error("Notification unavailable");
  if(!data || data.id!==id)return null;
  try {
    return {notice:(await project([data]))[0],type:data.source_entity_type,sourceId:data.source_entity_id};
  } catch { return null; }
}

// Use the same record resolver as the web opener. Only a recipient-checked
// bell row can supply its source. Resolving never acknowledges the alert.
async function authorizedPath(record:NonNullable<Awaited<ReturnType<typeof lookup>>>) {
  const {type,sourceId}=record;
  if(!type || !positive.safeParse(sourceId).success)return null;
  try {
    const db=await createClient();
    const {data:path,error}=await db.rpc("f10_notification_target",{source_type:type,source_id:sourceId});
    return !error && typeof path==="string" && /^\/[a-z][a-z0-9/?&=#._-]{0,255}$/.test(path) && !path.includes("..") ? path : null;
  } catch { return null; }
}

export async function noticeForEvent(profileId:number,id:number,resolveTarget=false) {
  const record=await lookup(profileId,id);
  if(!record)return null;
  return {...record.notice,path:resolveTarget?await authorizedPath(record):null};
}

async function pageOf(profileId:number,page:number,size:number) {
  const {query,project}=await personalRows(profileId);
  const start=(page-1)*size;
  const {data,error}=await query.order("created_at",{ascending:false}).order("id",{ascending:false}).range(start,start+size);
  if(error || !Array.isArray(data))throw Error("Notifications unavailable");
  const rows=await project(data);
  if(new Set(rows.map(item=>item.notificationId)).size!==rows.length)throw Error("Duplicate notifications");
  return {items:rows.slice(0,size),more:rows.length>size};
}

export async function activity(ctx:AuthContext):Promise<{recent:WorkItem[],unread:number|null,warnings:string[]}> {
  if(!canUseApplication(ctx)||!ctx.profile) return {recent:[],unread:null,warnings:["Notifications unavailable"]};
  const [feed,badge]=await Promise.allSettled([pageOf(ctx.profile.id,1,5),readUnreadNotificationCount(ctx)]);
  const warnings:string[]=[];
  if(feed.status!=="fulfilled")warnings.push("Recent activity is unavailable.");
  const unread=badge.status==="fulfilled"&&badge.value.success?badge.value.data.count:null;
  if(unread===null)warnings.push("Unread count is unavailable.");
  const recent:WorkItem[]=feed.status==="fulfilled"?feed.value.items.map(n=>({
    id:"notice/"+n.notificationId, title:n.title, summary:n.summary, reference:n.reference, area:n.area,
    priority:n.priority,status:n.read?"Read":"Unread",due:null,group:"work",actions:[],
    target:{kind:"notification",notificationId:n.notificationId},revision:n.revision,createdAt:n.createdAt,
  })):[];
  return {recent,unread,warnings};
}

export async function notifications(ctx:AuthContext,input:{page:number}|{notificationId:number,markRead:boolean}) {
  const unavailable={unavailable:true} as const;
  if(!canUseApplication(ctx)||!ctx.profile)return unavailable;
  if("page" in input) {
    if(!positive.safeParse(input.page).success || input.page>100000)return unavailable;
    return pageOf(ctx.profile.id,input.page,25);
  }
  const id=input.notificationId;
  const record=await lookup(ctx.profile.id,id);
  if(!record)return unavailable;
  const {notice:current}=record;
  if(input.markRead===true) {
    const done=current.read || (await changePersonalNotification(id,"read")).success;
    return done?{read:true}:unavailable;
  }
  return {...current,path:await authorizedPath(record)};
}
