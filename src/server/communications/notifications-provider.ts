import "server-only";
import { boundedQuery } from "@/lib/email/queue/runtime-limits";
import { createPrivateKey, createSign } from "node:crypto";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { reserveCommunicationBudget } from "./budget";
import { communicationFeatureEnabled } from "./providers/config";

type Env = Readonly<Record<string,string|undefined>>;
const oauthEndpoint="https://oauth2.googleapis.com/token";
const scope="https://www.googleapis.com/auth/firebase.messaging";
const privateKeyLabel="PRIVATE KEY";
function sender(env:Env) {
  const project=env.ERP_FCM_PROJECT_ID, email=env.ERP_FCM_CLIENT_EMAIL, key=env.ERP_FCM_PRIVATE_KEY?.replace(/\\n/g,"\n");
  if ((!communicationFeatureEnabled("push",env) && env.ERP_COMM_CONTROL_PUSH_ENABLED!=="true") || !project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
      !email || !/^[a-zA-Z0-9._-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(email) ||
      !key?.startsWith(`-----BEGIN ${privateKeyLabel}-----`) || !key.trimEnd().endsWith(`-----END ${privateKeyLabel}-----`)) return null;
  return {project,email,key};
}
export function pushConfigured(env:Env=process.env) {return communicationFeatureEnabled("push",env) && sender(env)!==null;}
export function controlPushConfigured(env: Env = process.env) {
  return env.ERP_COMM_CONTROL_PUSH_ENABLED === "true" && sender(env) !== null;
}
const claim=z.strictObject({jobId:z.uuid(),lease:z.uuid(),profileId:z.string().regex(/^[1-9][0-9]*$/),sessionId:z.uuid(),control:z.boolean()});
const delivery=z.strictObject({token:z.string().min(32).max(4096),eventId:z.uuid(),accountId:z.uuid(),category:z.enum(["direct","groups","mentions","erp","intake","leaveStart","timesheet","budget","ptt","sos","moderation"]),label:z.string().max(120).optional(),sound:z.boolean(),vibrate:z.boolean()});
type Delivery=z.infer<typeof delivery>;
type Outcome="accepted"|"retry"|"held"|"failed"|"suppressed"|"invalidToken";
export function fcmMessage(input:Delivery, ttlSeconds=300) {
  const d=delivery.parse(input);
  // Only send the dispatch reference and fallback category. Android asks the
  // recipient's session for the current subject and summary after delivery.
  const category=d.category==="budget"?"control":d.category==="moderation"?"erp":d.category;
  const data:Record<string,string>={eventId:d.eventId,accountId:d.accountId,category,sound:String(d.sound),vibrate:String(d.vibrate)};
  if (["direct","groups","mentions"].includes(d.category) && d.label) data.label=d.label;
  return {message:{token:d.token,data,android:{priority:"HIGH",ttl:`${ttlSeconds}s`,restricted_package_name:"net.algt.mobiledms"}}};
}
const base64=(value:object)=>Buffer.from(JSON.stringify(value)).toString("base64url");
async function accessToken(config:NonNullable<ReturnType<typeof sender>>,fetcher:typeof fetch) {
  const now=Math.floor(Date.now()/1000);
  const content=base64({alg:"RS256",typ:"JWT"})+"."+base64({iss:config.email,scope,aud:oauthEndpoint,iat:now,exp:now+300});
  const assertion=content+"."+createSign("RSA-SHA256").update(content).sign(config.key,"base64url");
  const response=await fetcher(oauthEndpoint,{method:"POST",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(5000),
    body:new URLSearchParams({grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion})});
  if (!response.ok) throw Error("Sender authorization unavailable");
  return z.object({access_token:z.string().min(10),token_type:z.string().regex(/^Bearer$/i)}).parse(await response.json()).access_token;
}

async function sendPush(project:string, token:string, payload:ReturnType<typeof fcmMessage>, fetcher:typeof fetch) {
  const response=await fetcher("https://fcm.googleapis.com/v1/projects/"+project+"/messages:send",{
    method:"POST",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(7000),
    headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(payload)});
  return classifyFcm(response);
}
export async function classifyFcm(response:Response):Promise<Outcome> {
  if (response.ok) {
    const result=z.object({name:z.string().regex(/^projects\/[^/]+\/messages\/[^/]+$/)}).safeParse(await response.json().catch(()=>null));
    return result.success ? "accepted" : "retry";
  }
  if (response.status===429 || response.status>=500) return "retry";
  const body=await response.json().catch(()=>null);
  if (Array.isArray(body?.error?.details) && body.error.details.some((d:Record<string,unknown>)=>
    d?.["@type"]==="type.googleapis.com/google.firebase.fcm.v1.FcmError" && d.errorCode==="UNREGISTERED")) return "invalidToken";
  return [401,403,404].includes(response.status) ? "held" : "failed";
}
async function workerRpc(op:string,args:Record<string,unknown>) {
  const {error,data}=await boundedQuery(createAdminClient().rpc("erp_notification_worker",{p_op:op,p_args:args}));
  if (error) throw Error("Dispatch persistence unavailable");
  return data;
}
async function reservePush(request:Parameters<typeof reserveCommunicationBudget>[0]) {
  return reserveCommunicationBudget(request,{store:{async transact(command,payload) {
    const {data,error}=await boundedQuery(createAdminClient().rpc("erp_comm_budget_command",{p_command:command,p_payload:payload}));
    if(error) throw Error("Dispatch budget unavailable");
    return data;
  }}});
}
type WorkerDeps={hardEnd?:number;env?:Env;rpc?:typeof workerRpc;reserve?:typeof reserveCommunicationBudget;fetcher?:typeof fetch};
export async function dispatchOnePush(deps:WorkerDeps={}) {
  const config=sender(deps.env??process.env);
  const timeFor = (ms:number) => deps.hardEnd === undefined || Date.now()+ms < deps.hardEnd;
  if (!config || !timeFor(22000)) return {state:"held"};
  const rpc=deps.rpc??workerRpc,fetcher=deps.fetcher??fetch;
  const env=deps.env??process.env;
  const ordinary=communicationFeatureEnabled("push",env),control=env.ERP_COMM_CONTROL_PUSH_ENABLED==="true";
  const next=await rpc("claim",{ordinary,control});
  if (!next || !timeFor(22000)) return {state:"idle"};
  const job=claim.parse(next);
  const args={jobId:job.jobId,lease:job.lease};
  let outcome:Outcome="held";
  try {
    const binding={actorSessionId:job.sessionId,command:{op:"notifications.deliver",args}};
    const permit=job.control?null:await (deps.reserve??reservePush)({feature:"push",scope:"communications",actorId:job.profileId,
      operationId:job.lease,binding,upperBoundMicros:BigInt(0),liabilityEndsAt:new Date(Date.now()+120000)});
    if (timeFor(22000) && ((job.control && control) || (ordinary && permit?.ok))) {
      const dispatchArgs=permit?.ok?{...args,permitId:permit.permitId}:args;
      const prepared=await rpc("prepare",dispatchArgs);
      if (!timeFor(22000)) outcome="held";
      else if (!prepared) outcome="suppressed";
      else {
        delivery.parse(prepared);
        const token=await accessToken(config,fetcher);
        const confirmed=timeFor(17000) ? await rpc("confirm",dispatchArgs) : null;
        if (!timeFor(17000)) outcome="held";
        else if (!confirmed) outcome="suppressed";
        else {
          const payload=fcmMessage(delivery.parse(confirmed));
          outcome="retry";
          outcome=await sendPush(config.project,token,payload,fetcher);
        }
      }
    }
  } finally {
    // A crashed process keeps a bounded lease. The phone suppresses repeated provider
    // deliveries by account+event after an ambiguous POST or lost settlement.
    if (!timeFor(5000) || await rpc("finish",{...args,outcome})!==true) throw Error("Delivery receipt unavailable");
  }
  return {state:outcome};
}

export function continuousPushConfigured(env:Env=process.env) {
  if (env.ERP_COMM_MANUAL_COST_ENABLED!=="true" || env.ERP_COMM_PUSH_WORKER_ENABLED!=="true" || !pushConfigured(env)) return false;
  try {
    const config=sender(env);
    return config!==null && createPrivateKey(config.key).asymmetricKeyType==="rsa";
  } catch {
    return false;
  }
}

type ContinuousOperation="status"|"project"|"claim"|"prepare"|"confirm"|"finish";
export async function continuousNotificationRpc(op:ContinuousOperation,args:Record<string,unknown>) {
  const {error,data}=await boundedQuery(createAdminClient().rpc("erp_notification_continuous_worker",{p_op:op,p_args:args}));
  if (error) throw Error("Continuous push persistence unavailable");
  return data;
}

const continuousClaim=claim.extend({deadlineMs:z.number().int().positive()});
type ContinuousDeps={deploymentId:string;hardEnd:number;env?:Env;rpc?:typeof continuousNotificationRpc;fetcher?:typeof fetch};

/** A continuous lease owns only this attempt. Authorization and the current
 * recipient are rechecked after OAuth and before disclosing the FCM token. */
export async function dispatchOneContinuousPush(deps:ContinuousDeps):Promise<{state:Outcome|"idle"}> {
  const env=deps.env??process.env;
  if (!continuousPushConfigured(env)) return {state:"held"};
  const config=sender(env);
  if (!config || Date.now()+32_000>=deps.hardEnd) return {state:"held"};
  const rpc=deps.rpc??continuousNotificationRpc;
  const fetcher=deps.fetcher??fetch;
  const authority={deploymentId:deps.deploymentId,sos:communicationFeatureEnabled("sos",env)};
  const next=await rpc("claim",authority);
  if (!next) return {state:"idle"};
  const job=continuousClaim.parse(next);
  const args={...authority,jobId:job.jobId,lease:job.lease};
  const timeFor=(ms:number) => Date.now()+ms<deps.hardEnd;
  const beforeJobDeadline=(ms:number) => Date.now()+ms<job.deadlineMs;
  let outcome:Outcome="held";
  try {
    if (timeFor(27_000) && beforeJobDeadline(22_000)) {
      const prepared=await rpc("prepare",args);
      if (!prepared) outcome="suppressed";
      else if (timeFor(22_000) && beforeJobDeadline(17_000)) {
        const token=await accessToken(config,fetcher);
        if (timeFor(17_000) && beforeJobDeadline(12_000)) {
          const confirmed=await rpc("confirm",args);
          if (!confirmed) outcome="suppressed";
          else if (timeFor(12_000) && beforeJobDeadline(7_000)) {
            const ttl=Math.min(300,Math.floor((job.deadlineMs-Date.now()-7_000)/1_000));
            outcome="retry";
            outcome=await sendPush(config.project,token,fcmMessage(delivery.parse(confirmed),ttl),fetcher);
          }
        }
      }
    }
  } finally {
    if (!timeFor(5_000) || await rpc("finish",{...args,outcome})!==true) throw Error("Continuous push receipt unavailable");
  }
  return {state:outcome};
}
