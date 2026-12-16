import "server-only";
import { z } from "zod";
import { canUseApplication, hasPermissionsInScope, isGlobalAdmin, type AuthContext } from "@/lib/rbac/check";
import { getLinkedEmployeeId } from "@/lib/rbac/employee-access";
import { createClient } from "@/lib/supabase/server";
import { configuredPttTransport } from "@/server/communications/ptt";
import { mobileAccessRevision, mobileCapabilities, MobileDmsError } from "./dms";
import { ownAccess, staffCapabilities, type Db } from "./hr-reads";
import { subjectPhoto } from "./hr-photo";
import { requireMobileAuthContext } from "./session-authority";

/** Discard the entire response on a mid-read change, even if a single source
 * failed quietly because the employee moved branches or lost access. */
export async function assertFeedAccess(revision:string) {
  const context=await requireMobileAuthContext();
  const current=mobileAccessRevision(context,await getLinkedEmployeeId(context));
  if(current!==revision) throw new MobileDmsError("Your access changed. Refresh your work.",403);
}

const id = z.number().int().positive().safe();
const scopeChoices = z.array(z.object({companyId:id, branchId:id.nullable()})).max(26);
const radioProfile = z.object({profileId:z.string(), canCreatePttChannel:z.boolean()});

async function canUpload(db:Db, ctx:AuthContext) {
  // Match the actual destination picker. A role alone cannot select a closed company or branch.
  const {data,error} = await db.rpc("f07_upload_scope_choices", {
    p_search:"", p_after_company:0, p_after_branch:0,
  });
  if (error) throw Error("Upload scopes unavailable");
  return scopeChoices.parse(data).some(({companyId,branchId}) =>
    isGlobalAdmin(ctx) || hasPermissionsInScope(ctx, ["dms.documents.upload"], companyId, branchId) ||
    hasPermissionsInScope(ctx, ["dms.admin"], companyId, branchId));
}

async function canOpenRadio(db:Db, profileId:number) {
  if (!await configuredPttTransport()) return false;
  // The creator flag is never a prerequisite for listening. Channels, direct contacts,
  // terms, and each transmission still require admission by the communications service.
  const {data,error} = await db.rpc("erp_ptt_v1", {p_request:{op:"ptt.capabilities", args:{}}});
  if (error) throw Error("Radio access unavailable");
  return radioProfile.parse(data).profileId === String(profileId);
}

/** Project only labels and references that the current mobile session can actually use. */
export async function access(ctx:AuthContext) {
  if (!ctx.profile || !canUseApplication(ctx)) throw new MobileDmsError("ERP access unavailable.",403);
  const caps=mobileCapabilities(ctx);
  const db=await createClient();
  const [linked, upload, radio, self, team] = await Promise.allSettled([
    getLinkedEmployeeId(ctx),
    caps.upload ? canUpload(db, ctx) : false,
    canOpenRadio(db, ctx.profile.id),
    caps.hr ? ownAccess(db) : null,
    caps.hr ? staffCapabilities(db,null) : null,
  ]);
  // Do not convert a failed identity check into an apparently valid unlinked account.
  if (linked.status==="rejected") throw new MobileDmsError("Employee access could not be verified.");
  const accessWarnings:string[]=[];
  const own=self.status==="fulfilled" && self.value?.employeeId===linked.value ? self.value : null;
  const staff=team.status==="fulfilled" ? team.value : null;
  if (self.status==="rejected" || team.status==="rejected" ||
      (self.value && !own)) accessWarnings.push("Some HR shortcuts could not be verified.");
  if (upload.status==="rejected") accessWarnings.push("Upload access could not be verified.");
  if (radio.status==="rejected") accessWarnings.push("Radio access could not be verified.");

  // A supervisor's general permissions cannot stand in for a personal employee binding.
  const [personal,portrait]=await Promise.allSettled([
    own && staff?.expanded ? staffCapabilities(db,own.employeeId) : null,
    own?.profile ? subjectPhoto(own.employeeId,null,db) : null,
  ]);
  const expanded=personal.status==="fulfilled" ? personal.value?.expanded : null;
  if (personal.status==="rejected") accessWarnings.push("Personal work access could not be verified.");
  const attendanceMode=own?.attendance ? "personal" : staff?.roster ? "roster" : null;
  const queues={mine:!!own?.mine, leave:!!own?.leave, work:!!expanded?.work, services:!!expanded?.services,
    serviceReview:!!staff?.expanded?.serviceReview, proposals:!!staff?.approvalsProposal};
  const inbox=caps.inbox || Object.values(queues).some(Boolean) ||
    staff?.requestsTeam || staff?.approvalsGeneral || staff?.approvalsLeave;
  const shortcuts:string[]=[];
  if (upload.status==="fulfilled" && upload.value) shortcuts.push("upload");
  if (attendanceMode) shortcuts.push("attendance");
  if (inbox) shortcuts.push("inbox");
  if (radio.status==="fulfilled" && radio.value) shortcuts.push("radio");
  return {
    accessRevision:mobileAccessRevision(ctx,linked.value), shortcuts, attendanceMode, accessWarnings, queues,
    employeeId:own?.employeeId??null, photo:portrait.status==="fulfilled" ? portrait.value : null,
  };
}
