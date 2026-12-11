"use server";

import {randomUUID} from "node:crypto";
import {z} from "zod";
import {getDefaultEmailProvider} from "@/lib/email/providers/factory";
import {getAuthContext, type AuthContext} from "@/lib/rbac/check";
import {canSendLegacyExport} from "@/lib/email/legacy-export-policy";
import {createAdminClient} from "@/lib/supabase/admin";
import {createClient} from "@/lib/supabase/server";
import type {SendEmailResult, EmailAttachment} from "@/lib/email/email-types";
import {releaseDigest, releaseMessage, reportArtifactProof, type ReleaseMessage} from "@/lib/email/report-release";
import {runReport} from "@/lib/report-center/report-runner";
import {logAudit} from "./audit";

export type SendExportEmailInput = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  attachment?: EmailAttachment;
  release?: ReportMailReference;
  artifactProof?: string;
  context?: {moduleCode?: string; recordCount?: number; exportMode?: "selected" | "filtered" | "all"};
};
export type SendReportEmailInput = SendExportEmailInput & {
  attachment: EmailAttachment;
  runId?: number;
  artifactProof?: string;
  attachmentFormat?: string;
  attachmentFilename?: string;
  attachmentSizeBytes?: number;
};

const unavailable = "Report delivery could not be authorized. Check the report, current access and approval policy.";
function denied(error = unavailable, statusCode = 403): SendEmailResult {
  return {success:false, provider:"erp_provider", error, statusCode};
}

export async function getLegacyEmailExportAccess(): Promise<boolean> {
  try { return canSendLegacyExport(await getAuthContext()); } catch { return false; }
}

/** Caller-supplied bytes, module names and even global grants are not a release.
 * A source without a trusted renderer must use its own authorized delivery adapter. */
export async function sendExportEmail(input: SendExportEmailInput): Promise<SendEmailResult> {
  const ctx = await getAuthContext();
  if (!ctx.profile) return denied("Authentication required.",401);
  if (!canSendLegacyExport(ctx)) return denied();
  const ref = reference.safeParse(input.release);
  if (!ref.success) return denied("This export has no verified release. Use Report Center to prepare a report for approval.");
  const message = {...input};
  delete message.context;
  delete message.release;
  const parsed = releaseMessage.safeParse({...message,runId:ref.data.runId});
  if (!parsed.success || releaseDigest(parsed.data) !== ref.data.digest) return denied();
  return dispatchReportEmail(ref.data);
}

const id = z.number().int().safe().positive();
const reference = z.strictObject({
  runId:id, digest:z.string().regex(/^[a-f0-9]{64}$/), requestId:z.uuid(), operationId:z.uuid(), step:id,
});
export type ReportMailReference = z.infer<typeof reference>;
const stored = reference.omit({runId:true}).extend({
  state:z.string(), mine:z.boolean(), reportCode:z.string(), payload:releaseMessage,
});

async function step(runId: number, digest: string | null, command: Record<string,unknown>) {
  const db = await createClient();
  const {data,error} = await db.rpc("global_report_mail_step", {p_run:runId,p_digest:digest,p_command:command});
  if (error || !data) throw Error(unavailable);
  return data;
}

async function currentArtifact(ctx: AuthContext, mail:ReleaseMessage, mine:boolean) {
  if (!ctx.profile || (mine && !canSendLegacyExport(ctx))) throw Error(unavailable);
  const {data:r,error} = await createAdminClient().from("erp_report_runs")
    .select("run_by,report_code,owner_company_ids,filters_json,selected_template_id")
    .eq("id",mail.runId).eq("run_status","success").eq("output_format","email").eq("sensitive_profile","normal").maybeSingle();
  if (error || !r || (mine && r.run_by !== ctx.profile.id) || !r.run_by || r.owner_company_ids?.length !== 1)
    throw Error(unavailable);
  const result = await runReport({
    reportCode:r.report_code, outputFormat:"email", requestedByUserId:ctx.profile.id,
    ownerCompanyIds:r.owner_company_ids, filters:r.filters_json, templateId:r.selected_template_id ?? undefined,
  },ctx,{refreshInteractiveActor:getAuthContext});
  if (reportArtifactProof(r.run_by,mail.runId,r.report_code,result,mail.attachment) !== mail.artifactProof)
    throw Error(unavailable);
  return r.report_code as string;
}

export type ReportMailSubmission = SendEmailResult & {pendingRunId?:number};
/** Submission never sends. The material snapshot is immutable even across an uncertain retry. */
export async function sendReportEmail(input:SendReportEmailInput):Promise<ReportMailSubmission> {
  try {
    const ctx = await getAuthContext();
    if (!ctx.profile || !canSendLegacyExport(ctx)) return denied();
    const {attachmentFilename,attachmentSizeBytes,attachmentFormat,...message} = input;
    delete message.context;
    const parsed = releaseMessage.safeParse(message);
    if (!parsed.success) return denied();
    const mail = parsed.data;
    if ((attachmentFilename !== undefined && attachmentFilename !== mail.attachment.filename) ||
        (attachmentSizeBytes !== undefined && attachmentSizeBytes !== mail.attachment.sizeBytes) ||
        (attachmentFormat !== undefined && !["csv","excel","pdf"].includes(attachmentFormat))) return denied();
    await currentArtifact(ctx,mail,true);
    const digest = releaseDigest(mail);
    const stage = await createAdminClient().rpc("global_report_mail_stage",{
      p_run:mail.runId, p_actor:ctx.profile.id, p_digest:digest, p_payload:mail,
    });
    if (stage.error || stage.data !== true) return denied();
    const result = await step(mail.runId,digest,{kind:"submit",idempotencyKey:randomUUID(),reason:"Request external report delivery"});
    if (!["awaiting","authorized"].includes(result.state)) return denied("Check the existing delivery record before retrying.");
    return {success:false,provider:"erp_provider",statusCode:202,pendingRunId:mail.runId,
      error:"Report email #"+mail.runId+" is awaiting release. No email was sent."};
  } catch { return denied(); }
}

async function readRelease(runId:number) {
  const ctx = await getAuthContext();
  if (!ctx.profile) throw Error(unavailable);
  const authorized = await step(id.parse(runId),null,{kind:"read"});
  const payload = await createAdminClient().rpc("global_report_mail_payload",{p_run:runId,p_digest:authorized.digest});
  if (payload.error) throw Error(unavailable);
  const row = stored.parse({...authorized,payload:payload.data});
  if (row.payload.runId !== runId || releaseDigest(row.payload) !== row.digest) throw Error(unavailable);
  if (await currentArtifact(ctx,row.payload,row.mine) !== row.reportCode) throw Error(unavailable);
  return {row,ctx};
}

export async function readReportEmailRelease(runId:number) {
  try {
    const {row} = await readRelease(runId);
    const {payload,...info} = row;
    return {success:true as const, data:{...info,runId,to:payload.to,cc:payload.cc,bcc:payload.bcc,
      subject:payload.subject,body:payload.body,attachment:payload.attachment}};
  } catch { return {success:false as const,error:unavailable}; }
}

export async function decideReportEmail(ref:ReportMailReference, decision:"approve"|"reject"|"return", reason:string) {
  try {
    const valid = reference.parse(ref);
    const {ctx,row} = await readRelease(valid.runId);
    if (row.mine || row.digest !== valid.digest || row.state !== "awaiting" || !ctx.profile) throw Error(unavailable);
    const result = await step(valid.runId,valid.digest,{
      kind:"decide",requestId:valid.requestId,step:valid.step,principalId:ctx.profile.id,
      decision:z.enum(["approve","reject","return"]).parse(decision),
      reason:z.string().trim().min(1).max(2000).parse(reason),idempotencyKey:randomUUID(),
    });
    return {success:true,state:String(result.state)};
  } catch { return {success:false,error:unavailable}; }
}

/** The send boundary accepts only an exact reviewed reference. No caller bytes or recipients. */
export async function dispatchReportEmail(ref:ReportMailReference):Promise<SendEmailResult> {
  let reserved = false;
  try {
    const valid = reference.parse(ref);
    const {row} = await readRelease(valid.runId);
    if (!row.mine || row.state !== "authorized" || row.digest !== valid.digest ||
      row.requestId !== valid.requestId || row.operationId !== valid.operationId || row.step !== valid.step) return denied();
    const provider = await getDefaultEmailProvider();
    const command = {requestId:row.requestId,operationId:row.operationId,step:row.step};
    const claim = await step(valid.runId,row.digest,{...command,kind:"claim",idempotencyKey:randomUUID(),reason:"Release approved report email"});
    if (claim.mayExecute !== true || claim.replayed !== false || claim.state !== "executing" ||
        claim.operationId !== valid.operationId || claim.requestId !== valid.requestId) return denied();
    reserved = true;
    const mail = row.payload;
    const result = await provider.sendEmail({to:mail.to,cc:mail.cc,bcc:mail.bcc,subject:mail.subject,
      textBody:mail.body,attachments:[mail.attachment]}).catch(() => ({ok:false}));
    const accepted = result.ok === true;
    const receipt = await createAdminClient().rpc("global_report_mail_record",{
      p_run:valid.runId,p_operation:valid.operationId,p_accepted:accepted,p_provider:provider.config.providerCode,
    });
    if (receipt.error || receipt.data !== true) throw Error("Unconfirmed");
    const finished = await step(valid.runId,row.digest,{...command,kind:"finish",idempotencyKey:randomUUID(),
      reason:accepted ? "Provider accepted the report email" : "Provider acceptance unconfirmed"});
    await logAudit({module_code:"REPORTS",entity_name:"erp_report_runs",entity_id:valid.runId,
      entity_reference:valid.operationId,action:accepted?"email_send_success":"email_send_failed",
      new_values:{digest:valid.digest,provider_accepted:accepted}}).catch(() => {});
    if (finished.state !== "completed" || !accepted) throw Error("Unconfirmed");
    return {success:true,provider:provider.config.providerCode,statusCode:202};
  } catch {
    return reserved ? denied("Delivery is unconfirmed. Check the operation and provider log before retrying.",409) : denied();
  }
}

export async function listReportEmailReviews(reportCode:string,before?:number) {
  try {
    const ctx=await getAuthContext();
    if (!ctx.profile || !z.string().min(1).max(100).safeParse(reportCode).success) throw Error(unavailable);
    const candidates=await createAdminClient().rpc("global_report_mail_candidates",{
      p_actor:ctx.profile.id,p_code:reportCode,p_before:before===undefined?null:id.parse(before),
    });
    if (candidates.error) throw Error(unavailable);
    const rows=z.array(z.strictObject({run_id:id})).max(11).parse(candidates.data);
    const items=await Promise.all(rows.slice(0,10).map(async ({run_id})=>{
      const checked=await step(run_id,null,{kind:"read"}).catch(()=>null);
      if (!checked || checked.reportCode!==reportCode) return null;
      return {runId:run_id,state:String(checked.state),mine:checked.mine===true};
    }));
    const current=await getAuthContext();
    if (current.profile?.id!==ctx.profile.id) throw Error(unavailable);
    return {success:true as const,items:items.filter(item=>item!==null),more:rows.length>10?rows[9].run_id:undefined};
  } catch {return {success:false as const,error:unavailable};}
}
