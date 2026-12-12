"use server";
import {saveWorkspaceRecord, type WorkspaceSaveResult} from "@/server/workspace-save";
import type {WorkspaceSaveContract} from "@/lib/workspace/save-contract";
import { workspaceValidationFailure } from "@/lib/workspace/field-errors";
import {saveNumberedRecruitment} from "@/server/numbered-recruitment-save";
import {requisitionCreationSchema,candidateConversionInputSchema,requisitionCreationContractSchema,candidateConversionContractSchema,candidateConversionPreparationSchema,recruitmentId,canCreateRecruitmentDestination,type RequisitionCreationInput,type CandidateConversionInput,type RequisitionCreationReceipt,type CandidateConversionReceipt,type CandidateConversionPreparation,type RecruitmentMutationResult} from "@/lib/hr/numbered-recruitment-contract";

import { literalContains } from "@/lib/reads/search";
import { logger } from "@/lib/logger";
import { getAuthContext, hasPermission, hasPermissionInScope, hasGlobalPermission } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import type { RecruitmentSummary } from "@/lib/reads/hr-recruitment-summary-schema";
import { logAudit } from "@/server/actions/audit";
import { readRecruitmentSummary } from "@/server/reads/hr-recruitment-summary";
import { readCandidateRecord } from "@/server/reads/hr-candidate-record";
import { canBrowseEmployees, employeeAccessFromSubject, getLinkedEmployeeId } from "@/lib/rbac/employee-access";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { isDefiniteRecruitmentRejection, offerValues } from "@/lib/hr/recruitment-lifecycle-contract";
import {
  candidateDocumentLinkInput, candidateDocumentLinkReceipt, candidateLinkId, candidateLinkOperation, matchesCandidateDocumentLink,
  type CandidateDocumentLinkInput, type CandidateDocumentLinkReceipt,
} from "@/lib/hr/candidate-document-link-contract";

// ============================================================================
// Shared result type
// ============================================================================

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
};

export async function getRecruitmentSalaryAccess(requisitionId: number | null): Promise<ActionResult<{canView:boolean;canManage:boolean;companyId:number|null;branchId:number|null}>> {
  const ctx=await getAuthContext();
  if(!hasPermission(ctx,'hr.recruitment.view')&&!hasPermission(ctx,'hr.recruitment.manage')) return {success:false,error:'Permission denied'};
  let companyId:number|null=null,branchId:number|null=null;
  if(requisitionId!==null){
    if(!Number.isSafeInteger(requisitionId)||requisitionId<=0)return {success:false,error:'Invalid requisition'};
    const db=await createClient();const r=await db.from('hr_job_requisitions').select('owner_company_id,branch_id').eq('id',requisitionId).is('deleted_at',null).single();
    if(r.error||!r.data)return {success:false,error:'Requisition unavailable'};
    companyId=r.data.owner_company_id;branchId=r.data.branch_id;
  }
  const allowed=(code:string)=>companyId===null?hasGlobalPermission(ctx,code):hasPermissionInScope(ctx,code,companyId,branchId);
  const canView=allowed('hr.payroll.view');
  return {success:true,data:{canView,canManage:canView&&allowed('hr.payroll.manage'),companyId,branchId}};
}

// ============================================================================
// Audit helper
// ============================================================================

type RecruitmentAuditParams = {
  action: string;
  entity_name: string;
  entity_id: number;
  entity_reference?: string;
  candidate_id?: number;
  candidate_code?: string;
  candidate_name?: string;
  requisition_id?: number;
  requisition_code?: string;
  employee_id?: number;
  employee_code?: string;
  extra?: Record<string, unknown>;
};

async function recruitmentAuditLog(params: RecruitmentAuditParams): Promise<void> {
  const actionMap: Record<string, "create" | "update" | "delete" | "view" | "archive"> = {
    create: "create", update: "update", delete: "delete", view: "view", archive: "delete",
  };
  await logAudit({
    module_code: "HR",
    entity_name: params.entity_name,
    entity_id: params.entity_id,
    entity_reference: params.entity_reference ?? "",
    action: actionMap[params.action] ?? "update",
    new_values: {
      ...(params.candidate_id !== undefined && { candidate_id: params.candidate_id }),
      ...(params.candidate_code !== undefined && { candidate_code: params.candidate_code }),
      ...(params.candidate_name !== undefined && { candidate_name: params.candidate_name }),
      ...(params.requisition_id !== undefined && { requisition_id: params.requisition_id }),
      ...(params.requisition_code !== undefined && { requisition_code: params.requisition_code }),
      ...(params.employee_id !== undefined && { employee_id: params.employee_id }),
      ...(params.employee_code !== undefined && { employee_code: params.employee_code }),
      ...params.extra,
    },
  });
}

// ============================================================================
// Zod Schemas
// ============================================================================

const recruitmentListParamsSchema = z.object({
  search: z.string().optional(),
  status: z.string().optional(),
  pipelineStage: z.string().optional(),
  requisitionId: z.number().optional(),
  nationalityId: z.number().optional(),
  source: z.string().optional(),
  ownerCompanyId: z.number().optional(),
  departmentId: z.number().optional(),
  interviewerId: z.number().optional(),
  assignedTo: z.number().optional(),
  page: z.number().min(1).default(1),
  pageSize: z.number().min(1).max(200).default(50),
});

const jobRequisitionUpdateSchema = z.object({
  requisition_title: z.string().min(1).optional(),
  owner_company_id: z.number().optional().nullable(),
  branch_id: z.number().optional().nullable(),
  department_id: z.number().optional().nullable(),
  designation_id: z.number().optional().nullable(),
  work_site_id: z.number().optional().nullable(),
  requested_by: z.number().optional().nullable(),
  hiring_manager_id: z.number().optional().nullable(),
  employment_type_id: z.number().optional().nullable(),
  employee_category_id: z.number().optional().nullable(),
  vacancies_count: z.number().min(1).optional(),
  target_start_date: z.string().optional().nullable(),
  requisition_status: z.enum(["draft", "open", "on_hold", "filled", "cancelled", "closed"]).optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
  budgeted_salary_min: z.number().min(0).optional().nullable(),
  budgeted_salary_max: z.number().min(0).optional().nullable(),
  job_description: z.string().optional().nullable(),
  requirements: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

const candidateCreateSchema = z.object({
  full_name_en: z.string().min(1, "Full name is required"),
  full_name_ar: z.string().optional().nullable(),
  requisition_id: z.number().optional().nullable(),
  gender: z.enum(["male", "female"]).optional().nullable(),
  nationality_id: z.number().optional().nullable(),
  date_of_birth: z.string().optional().nullable(),
  mobile_number: z.string().optional().nullable(),
  email: z.string().email("Invalid email").optional().nullable().or(z.literal("")),
  current_location: z.string().optional().nullable(),
  source: z.enum(["direct", "referral", "agency", "walk_in", "online", "other"]).optional().nullable(),
  agency_name: z.string().optional().nullable(),
  referred_by_employee_id: z.number().optional().nullable(),
  current_employer: z.string().optional().nullable(),
  current_position: z.string().optional().nullable(),
  expected_salary: z.number().min(0).optional().nullable(),
  notice_period_days: z.number().min(0).optional().nullable(),
  candidate_status: z.enum(["new", "screening", "shortlisted", "interview", "selected", "offered", "accepted", "rejected", "withdrawn", "hired", "blacklisted"]).default("new"),
  pipeline_stage: z.enum(["new", "screening", "shortlisted", "interview", "offer", "onboarding", "hired", "closed"]).default("new"),
  rating: z.enum(["excellent", "good", "average", "weak", "not_suitable"]).optional().nullable(),
  availability_date: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

const candidateUpdateSchema = candidateCreateSchema.partial();

const candidateStatusSchema = z.object({
  candidate_status: z.enum(["new", "screening", "shortlisted", "interview", "selected", "offered", "accepted", "rejected", "withdrawn", "hired", "blacklisted"]),
  pipeline_stage: z.enum(["new", "screening", "shortlisted", "interview", "offer", "onboarding", "hired", "closed"]).optional(),
  notes: z.string().optional().nullable(),
});

const interviewCreateSchema = z.object({
  interview_round: z.enum(["screening", "first", "second", "technical", "final", "other"]).default("first"),
  interview_datetime: z.string().optional().nullable(),
  interview_location: z.string().optional().nullable(),
  interviewer_id: z.number().optional().nullable(),
  interview_status: z.enum(["scheduled", "completed", "cancelled", "no_show", "rescheduled"]).default("scheduled"),
  requisition_id: z.number().optional().nullable(),
  result: z.enum(["pass", "hold", "fail", "pending"]).optional().nullable(),
  score: z.number().min(0).optional().nullable(),
  feedback: z.string().optional().nullable(),
  next_step: z.string().optional().nullable(),
});

const interviewUpdateSchema = interviewCreateSchema.partial();

const interviewCompleteSchema = z.object({
  result: z.enum(["pass", "hold", "fail", "pending"]),
  score: z.number().min(0).optional().nullable(),
  feedback: z.string().optional().nullable(),
  next_step: z.string().optional().nullable(),
});

// Legacy callers fail closed at the native command guard; their parser still
// uses the same real field dictionary as the supported versioned UI.
const offerCreateSchema = offerValues;
const offerUpdateSchema = z.object(offerValues.shape).partial().strict();

const offerStatusSchema = z.object({
  offer_status: z.enum(["draft", "pending_approval", "approved", "sent", "accepted", "rejected", "withdrawn", "expired", "cancelled"]),
  notes: z.string().optional().nullable(),
});

const onboardingTaskCreateSchema = z.object({
  candidate_id: z.number().optional().nullable(),
  employee_id: z.number().optional().nullable(),
  task_title: z.string().min(1, "Task title is required"),
  task_category: z.enum(["document", "medical", "visa", "training", "site_access", "payroll", "it", "operations", "hr", "other"]).optional().nullable(),
  task_status: z.enum(["pending", "in_progress", "completed", "blocked", "not_applicable", "cancelled"]).default("pending"),
  assigned_to: z.number().optional().nullable(),
  due_date: z.string().optional().nullable(),
  dms_document_id: z.number().optional().nullable(),
  related_record_type: z.string().optional().nullable(),
  related_record_id: z.number().optional().nullable(),
  notes: z.string().optional().nullable(),
});

const onboardingTaskUpdateSchema = onboardingTaskCreateSchema.partial();

// ============================================================================
// Row types
// ============================================================================

export type JobRequisitionRow = {
  id: number;
  requisition_code: string | null;
  requisition_title: string;
  owner_company_id: number | null;
  branch_id: number | null;
  department_id: number | null;
  designation_id: number | null;
  work_site_id: number | null;
  requested_by: number | null;
  hiring_manager_id: number | null;
  employment_type_id: number | null;
  employee_category_id: number | null;
  vacancies_count: number;
  target_start_date: string | null;
  requisition_status: string;
  priority: string;
  budgeted_salary_min: number | null;
  budgeted_salary_max: number | null;
  job_description: string | null;
  requirements: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: number | null;
  deleted_at: string | null;
  // Joins
  owner_company?: { id: number; legal_name_en: string; company_code: string } | null;
  branch?: { id: number; branch_name_en: string } | null;
  department?: { id: number; department_name_en: string } | null;
  designation?: { id: number; designation_name_en: string } | null;
  work_site?: { id: number; site_name: string } | null;
  employment_type?: { id: number; name_en: string } | null;
};

export type CandidateRow = {
  id: number;
  candidate_code: string | null;
  requisition_id: number | null;
  full_name_en: string;
  full_name_ar: string | null;
  gender: string | null;
  nationality_id: number | null;
  date_of_birth: string | null;
  mobile_number: string | null;
  email: string | null;
  current_location: string | null;
  source: string | null;
  agency_name: string | null;
  referred_by_employee_id: number | null;
  current_employer: string | null;
  current_position: string | null;
  expected_salary: number | null;
  notice_period_days: number | null;
  candidate_status: string;
  pipeline_stage: string;
  rating: string | null;
  availability_date: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  workspace_revision: number;
  joining_status:'not_started'|'in_progress'|'completed'|'cancelled'|'no_show';
  created_by: number | null;
  deleted_at: string | null;
  // Joins
  requisition?: { id: number; requisition_code: string | null; requisition_title: string } | null;
  nationality?: { id: number; name_en: string } | null;
  referred_by?: { id: number; full_name_en: string; employee_code: string } | null;
};

export type InterviewRow = {
  id: number;
  candidate_id: number;
  requisition_id: number | null;
  interview_round: string;
  interview_datetime: string | null;
  interview_location: string | null;
  interviewer_id: number | null;
  interview_status: string;
  result: string | null;
  score: number | null;
  feedback: string | null;
  next_step: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  candidate?: { id: number; candidate_code: string | null; full_name_en: string } | null;
  interviewer?: { id: number; full_name_en: string | null } | null;
};

export type OfferRow = {
  id: number;
  candidate_id: number;
  requisition_id: number | null;
  offer_status: string;
  offer_date: string | null;
  valid_until: string | null;
  proposed_joining_date: string | null;
  owner_company_id: number | null;
  branch_id: number | null;
  department_id: number | null;
  designation_id: number | null;
  employment_type_id: number | null;
  basic_salary: number | null;
  gross_salary: number | null;
  currency: string;
  offer_document_id: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  candidate?: { id: number; candidate_code: string | null; full_name_en: string } | null;
  designation?: { id: number; designation_name_en: string } | null;
  department?: { id: number; department_name_en: string } | null;
};

export type OnboardingTaskRow = {
  id: number;
  candidate_id: number | null;
  employee_id: number | null;
  task_title: string;
  task_category: string | null;
  task_status: string;
  assigned_to: number | null;
  due_date: string | null;
  completed_by: number | null;
  completed_at: string | null;
  related_record_type: string | null;
  related_record_id: number | null;
  dms_document_id: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  candidate?: { id: number; candidate_code: string | null; full_name_en: string } | null;
  assigned_user?: { id: number; full_name_en: string | null } | null;
};

export type RecruitmentLinkRow = {
  id: number;
  employee_id: number;
  candidate_id: number | null;
  requisition_id: number | null;
  offer_id: number | null;
  converted_at: string;
  converted_by: number | null;
  conversion_notes: string | null;
  candidate?: { id: number; candidate_code: string | null; full_name_en: string } | null;
  requisition?: { id: number; requisition_code: string | null; requisition_title: string } | null;
};

// ============================================================================
// Job Requisitions
// ============================================================================

const REQ_JOINS = [
  "owner_company:owner_companies!hr_job_requisitions_owner_company_id_fkey(id,legal_name_en,company_code)",
  "branch:branches(id,branch_name_en)",
  "department:departments(id,department_name_en)",
  "designation:designations(id,designation_name_en)",
  "work_site:work_sites(id,site_name)",
  "employment_type:hr_employment_types(id,name_en)",
].join(",");

const requisitionChoice = z.object({
  id: z.int().positive(),
  requisition_code: z.string().nullable(),
  requisition_title: z.string(),
});

// Candidate forms need a label, never requisition budgets or private notes.
export async function listCandidateRequisitionChoices(
  search: string, selectedId: number | null,
): Promise<ActionResult<{rows: z.infer<typeof requisitionChoice>[]}>> {
  const criteria = z.object({search: z.string().trim().max(200), selectedId: z.int().positive().nullable()}).safeParse({search, selectedId});
  if (!criteria.success) return {success: false, error: "Invalid requisition search"};
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return {success: false, error: "Permission denied"};
    }
    const db = await createClient();
    const choices = () => db.from("hr_job_requisitions").select("id,requisition_code,requisition_title").is("deleted_at", null);
    const query = choices();
    if (criteria.data.search) {
      const pattern = literalContains(criteria.data.search);
      query.or(`requisition_code.ilike.${pattern},requisition_title.ilike.${pattern}`);
    }
    const result = await query.order("created_at", {ascending: false}).order("id", {ascending: false}).limit(200);
    if (result.error) throw Error("Requisition choices unavailable");
    const rows = z.array(requisitionChoice).max(200).parse(result.data);
    if (selectedId !== null && !rows.some(row => row.id === selectedId)) {
      const selected = await choices().eq("id", selectedId).maybeSingle();
      if (selected.error || (selected.data && selected.data.id !== selectedId)) throw Error("Selected requisition unavailable");
      if (selected.data) rows.unshift(requisitionChoice.parse(selected.data));
    }
    return {success: true, data: {rows}};
  } catch {
    return {success: false, error: "Requisition choices could not be loaded. Please retry."};
  }
}

export async function listJobRequisitions(
  params?: Partial<z.infer<typeof recruitmentListParamsSchema>>
): Promise<ActionResult<{ rows: JobRequisitionRow[]; totalCount: number; page: number; pageSize: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }

    const parsed = recruitmentListParamsSchema.safeParse(params ?? {});
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
    const { search, status, ownerCompanyId, departmentId, page, pageSize } = parsed.data;

    const supabase = await createClient();
    let query = supabase
      .from("hr_job_requisitions")
      .select(`*,${REQ_JOINS}`, { count: "exact" })
      .is("deleted_at", null);

    if (search) query = query.or(`requisition_code.ilike.%${search}%,requisition_title.ilike.%${search}%`);
    if (status) query = query.eq("requisition_status", status);
    if (ownerCompanyId) query = query.eq("owner_company_id", ownerCompanyId);
    if (departmentId) query = query.eq("department_id", departmentId);

    const from = (page - 1) * pageSize;
    const { data, error, count } = await query.order("created_at", { ascending: false }).range(from, from + pageSize - 1);
    if (error) return { success: false, error: error.message };
    return { success: true, data: { rows: (data ?? []) as unknown as JobRequisitionRow[], totalCount: count ?? 0, page, pageSize } };
  } catch (err) {
    logger.error("listJobRequisitions error", err);
    return { success: false, error: "Failed to list job requisitions" };
  }
}

export async function getJobRequisition(id: number): Promise<ActionResult<JobRequisitionRow>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_job_requisitions")
      .select(`*,${REQ_JOINS}`)
      .eq("id", id)
      .is("deleted_at", null)
      .single();
    if (error || !data) return { success: false, error: "Requisition not found" };
    return { success: true, data: data as unknown as JobRequisitionRow };
  } catch (err) {
    logger.error("getJobRequisition error", err);
    return { success: false, error: "Failed to get requisition" };
  }
}

export async function createJobRequisition(
  input: RequisitionCreationInput, contract?: WorkspaceSaveContract
): Promise<RecruitmentMutationResult<RequisitionCreationReceipt>> {
  try {
    const parsed = requisitionCreationSchema.safeParse(input);
    const identity = requisitionCreationContractSchema.safeParse(contract);
    if (!parsed.success || !identity.success) return {success:false,error:'Check the requisition values and reopen the creation form if its request identity is missing.'};
    const ctx = await getAuthContext();
    if (!canCreateRecruitmentDestination(ctx,parsed.data.owner_company_id,parsed.data.branch_id)) {
      return { success: false, error: "Requires numbering generation and recruitment management in the selected scope." };
    }
    const result=await saveNumberedRecruitment('requisition',parsed.data,identity.data);
    if(result.success)try{revalidatePath('/admin/hr/recruitment');revalidatePath('/admin/hr/recruitment/requisitions');}catch{/* The receipt already confirms the commit. */}
    return result;
  } catch {
    return { success: false, error: "Unable to authorize requisition creation." };
  }
}

export async function updateJobRequisition(
  id: number,
  input: z.infer<typeof jobRequisitionUpdateSchema>
): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = jobRequisitionUpdateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_job_requisitions").select("id, requisition_code").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Requisition not found" };

    const { error } = await supabase.from("hr_job_requisitions").update({ ...parsed.data, updated_by: ctx.profile?.id ?? null }).eq("id", id).is("deleted_at", null).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "update", entity_name: "hr_job_requisitions", entity_id: id, entity_reference: current.requisition_code ?? undefined, requisition_id: id, requisition_code: current.requisition_code ?? undefined });
    revalidatePath("/admin/hr/recruitment/requisitions");
    return { success: true };
  } catch (err) {
    logger.error("updateJobRequisition error", err);
    return { success: false, error: "Failed to update job requisition" };
  }
}

export async function archiveJobRequisition(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_job_requisitions").select("id, requisition_code").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Requisition not found" };

    const { error } = await supabase.from("hr_job_requisitions").update({ deleted_at: new Date().toISOString(), deleted_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "archive", entity_name: "hr_job_requisitions", entity_id: id, entity_reference: current.requisition_code ?? undefined });
    revalidatePath("/admin/hr/recruitment/requisitions");
    return { success: true };
  } catch (err) {
    logger.error("archiveJobRequisition error", err);
    return { success: false, error: "Failed to archive job requisition" };
  }
}

export async function changeJobRequisitionStatus(id: number, status: string, notes?: string): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const validStatuses = ["draft", "open", "on_hold", "filled", "cancelled", "closed"];
    if (!validStatuses.includes(status)) return { success: false, error: "Invalid status" };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_job_requisitions").select("id, requisition_code, requisition_status").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Requisition not found" };

    const { error } = await supabase.from("hr_job_requisitions").update({ requisition_status: status, updated_by: ctx.profile?.id ?? null, notes: notes ?? undefined }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "update", entity_name: "hr_job_requisitions", entity_id: id, entity_reference: current.requisition_code ?? undefined, extra: { old_status: current.requisition_status, new_status: status } });
    revalidatePath("/admin/hr/recruitment/requisitions");
    return { success: true };
  } catch (err) {
    logger.error("changeJobRequisitionStatus error", err);
    return { success: false, error: "Failed to change status" };
  }
}

// ============================================================================
// Candidates
// ============================================================================

const CAND_JOINS = [
  "requisition:hr_job_requisitions(id,requisition_code,requisition_title)",
  "nationality:countries(id,name_en)",
  "referred_by:employees!hr_candidates_referred_by_employee_id_fkey(id,full_name_en,employee_code)",
].join(",");

export async function listCandidates(
  params?: Partial<z.infer<typeof recruitmentListParamsSchema>>
): Promise<ActionResult<{ rows: CandidateRow[]; totalCount: number; page: number; pageSize: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = recruitmentListParamsSchema.safeParse(params ?? {});
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
    const { search, status, pipelineStage, requisitionId, nationalityId, source, page, pageSize } = parsed.data;

    const supabase = await createClient();
    let query = supabase.from("hr_candidates").select(`*,${CAND_JOINS}`, { count: "exact" }).is("deleted_at", null);

    if (search) query = query.or(`candidate_code.ilike.%${search}%,full_name_en.ilike.%${search}%,mobile_number.ilike.%${search}%,email.ilike.%${search}%`);
    if (status) query = query.eq("candidate_status", status);
    if (pipelineStage) query = query.eq("pipeline_stage", pipelineStage);
    if (requisitionId) query = query.eq("requisition_id", requisitionId);
    if (nationalityId) query = query.eq("nationality_id", nationalityId);
    if (source) query = query.eq("source", source);

    const from = (page - 1) * pageSize;
    const { data, error, count } = await query.order("created_at", { ascending: false }).range(from, from + pageSize - 1);
    if (error) return { success: false, error: error.message };
    return { success: true, data: { rows: (data ?? []) as unknown as CandidateRow[], totalCount: count ?? 0, page, pageSize } };
  } catch (err) {
    logger.error("listCandidates error", err);
    return { success: false, error: "Failed to list candidates" };
  }
}

export async function getCandidate(id: number): Promise<ActionResult<CandidateRow>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_candidates")
      .select(`*,${CAND_JOINS}`)
      .eq("id", id)
      .is("deleted_at", null)
      .single();
    if (error || !data) return { success: false, error: "Candidate not found" };
    return { success: true, data: data as unknown as CandidateRow };
  } catch (err) {
    logger.error("getCandidate error", err);
    return { success: false, error: "Failed to get candidate" };
  }
}

export async function createCandidate(input: z.infer<typeof candidateCreateSchema>,contract: WorkspaceSaveContract): Promise<WorkspaceSaveResult> {
  const ctx=await getAuthContext();
  if(!hasPermission(ctx,"hr.recruitment.manage")) return {success:false,error:"Permission denied"};
  const parsed=candidateCreateSchema.safeParse(input);
  if(!parsed.success) return workspaceValidationFailure(parsed.error.issues);
  const result=await saveWorkspaceRecord("hr_candidates",null,parsed.data,contract);
  if(result.success) revalidatePath("/admin/hr/recruitment/candidates");
  return result;
}

export async function updateCandidate(id: number,input: z.infer<typeof candidateUpdateSchema>,contract: WorkspaceSaveContract): Promise<WorkspaceSaveResult> {
  const ctx=await getAuthContext();
  if(!hasPermission(ctx,"hr.recruitment.manage")) return {success:false,error:"Permission denied"};
  const parsed=candidateUpdateSchema.safeParse(input);
  if(!parsed.success) return workspaceValidationFailure(parsed.error.issues);
  const result=await saveWorkspaceRecord("hr_candidates",id,parsed.data,contract);
  if(result.success) {revalidatePath("/admin/hr/recruitment/candidates");revalidatePath(`/admin/hr/recruitment/candidates/record/${id}`);}
  return result;
}

export async function archiveCandidate(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_candidates").select("id, candidate_code").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Candidate not found" };

    const { error } = await supabase.from("hr_candidates").update({ deleted_at: new Date().toISOString(), deleted_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "archive", entity_name: "hr_candidates", entity_id: id, entity_reference: current.candidate_code ?? undefined });
    revalidatePath("/admin/hr/recruitment/candidates");
    return { success: true };
  } catch (err) {
    logger.error("archiveCandidate error", err);
    return { success: false, error: "Failed to archive candidate" };
  }
}

export async function changeCandidateStatus(
  id: number,
  input: z.infer<typeof candidateStatusSchema>
): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = candidateStatusSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_candidates").select("id, candidate_code, full_name_en, candidate_status").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Candidate not found" };

    const updatePayload: Record<string, unknown> = { candidate_status: parsed.data.candidate_status, updated_by: ctx.profile?.id ?? null };
    if (parsed.data.pipeline_stage) updatePayload.pipeline_stage = parsed.data.pipeline_stage;

    const { error } = await supabase.from("hr_candidates").update(updatePayload).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "update", entity_name: "hr_candidates", entity_id: id, entity_reference: current.candidate_code ?? undefined, candidate_id: id, candidate_code: current.candidate_code ?? undefined, candidate_name: current.full_name_en, extra: { action_type: "candidate_status_changed", old_status: current.candidate_status, new_status: parsed.data.candidate_status } });
    revalidatePath(`/admin/hr/recruitment/candidates/record/${id}`);
    revalidatePath("/admin/hr/recruitment/candidates");
    return { success: true };
  } catch (err) {
    logger.error("changeCandidateStatus error", err);
    return { success: false, error: "Failed to change candidate status" };
  }
}

export async function getCandidatePipelineSummary(
  params?: { requisitionId?: number }
): Promise<ActionResult<Record<string, number>>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    let query = supabase.from("hr_candidates").select("pipeline_stage").is("deleted_at", null);
    if (params?.requisitionId) query = query.eq("requisition_id", params.requisitionId);
    const { data, error } = await query;
    if (error) return { success: false, error: error.message };

    const summary: Record<string, number> = {};
    for (const row of data ?? []) {
      summary[row.pipeline_stage] = (summary[row.pipeline_stage] ?? 0) + 1;
    }
    return { success: true, data: summary };
  } catch (err) {
    logger.error("getCandidatePipelineSummary error", err);
    return { success: false, error: "Failed to get pipeline summary" };
  }
}

// ============================================================================
// Candidate Documents
// ============================================================================

export type CandidateDocumentRow = {
  id: number;
  candidate_id: number;
  dms_document_id: number;
  document_purpose: string | null;
  verification_status: string;
  notes: string | null;
  created_at: string;
  deleted_at: string | null;
  dms_document?: { id: number; document_number: string | null; document_title: string | null } | null;
};

const documentChoice = z.object({id: candidateLinkId, document_no: z.string().min(1), title: z.string().nullable()});
export type CandidateDocumentChoice = z.infer<typeof documentChoice>;

export async function searchCandidateDocuments(candidateId: number, search: string): Promise<
  ActionResult<{rows: CandidateDocumentChoice[]; hasMore: boolean}> & {denied?: boolean}
> {
  const denied = {success: false, denied: true, error: "Document access is unavailable for this candidate."};
  const unavailable = {success: false, error: "Document search is unavailable. Please retry."};
  if (!candidateLinkId.safeParse(candidateId).success || typeof search !== "string" || search.length > 160) {
    return {success: false, error: "Check the candidate and use up to 160 search characters."};
  }
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage") ||
      !(hasPermission(ctx, "dms.documents.view") || hasPermission(ctx, "dms.admin"))) return denied;
    const parent = await readCandidateRecord({kind: "record", candidateId}, ctx);
    if (!parent.success) return parent.error === "Permission denied" ? denied : unavailable;
    const scope = parent.data.salaryAccess;
    if (parent.data.kind !== "record" || parent.data.candidate.id !== candidateId || !scope.canManageCandidate) return denied;

    // The request-bound client routes this read through f03_read_documents.
    // Apply the requisition scope before limiting, without fetching file contents.
    const db = await createClient();
    let query = db.from("dms_documents").select("id,document_no,title")
      .is("deleted_at", null).eq("is_archived", false).not("status", "in", '("archived","superseded")');
    if (scope.companyId !== null) query = query.eq("owning_company_id", scope.companyId);
    if (scope.branchId !== null) query = query.or(`owning_branch_id.is.null,owning_branch_id.eq.${scope.branchId}`);
    if (search.trim()) {
      const term = literalContains(search.trim());
      query = query.or(`document_no.ilike.${term},title.ilike.${term}`);
    }
    const {data, error} = await query.order("id", {ascending: false}).limit(41);
    if (error) return error.code === "42501" ? denied : unavailable;
    const rows = z.array(documentChoice).max(41).safeParse(data);
    if (!rows.success) return unavailable;
    return {success: true, data: {rows: rows.data.slice(0, 40), hasMore: rows.data.length > 40}};
  } catch {
    return unavailable;
  }
}

export async function listCandidateDocuments(candidateId: number): Promise<ActionResult<CandidateDocumentRow[]>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_candidate_documents")
      .select("*,dms_document:dms_documents(id,document_number,document_title)")
      .eq("candidate_id", candidateId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false });
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []) as unknown as CandidateDocumentRow[] };
  } catch (err) {
    logger.error("listCandidateDocuments error", err);
    return { success: false, error: "Failed to list documents" };
  }
}

export async function linkCandidateDmsDocument(
  candidateId: number,
  input: CandidateDocumentLinkInput,
  operationId: string,
): Promise<ActionResult<CandidateDocumentLinkReceipt> & { uncertain?: boolean; refreshPending?: true; superseded?: true }> {
  const candidate = candidateLinkId.safeParse(candidateId);
  const request = candidateDocumentLinkInput.safeParse(input);
  const operation = candidateLinkOperation.safeParse(operationId);
  if (!candidate.success || !request.success || !operation.success) {
    return { success: false, error: "Enter a valid document ID and purpose." };
  }

  let dispatched = false;
  const unconfirmed = { success: false, uncertain: true, error: "Document link unconfirmed. Retry the same request." };
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, uncertain: false, error: "Current recruitment access is unavailable." };
    }
    const db = await createClient();
    dispatched = true;
    const { data, error } = await db.rpc("link_hr_candidate_document", {
      p_candidate: candidate.data,
      p_document: request.data.dms_document_id,
      p_operation: operation.data,
      p_purpose: request.data.document_purpose ?? null,
      p_notes: request.data.notes ?? null,
    });
    if (error) {
      if (!isDefiniteRecruitmentRejection(error.code)) return unconfirmed;
      const message = error.code === "PT409"
        ? "The original link request no longer matches the active link. Refresh the record before linking again."
        : "The candidate or document could not be linked. Check current access and document details.";
      return { success: false, uncertain: false, error: message, ...(error.code === "PT409" && { superseded: true as const }) };
    }
    const receipt = candidateDocumentLinkReceipt.safeParse(data);
    if (!receipt.success || !matchesCandidateDocumentLink(receipt.data, candidate.data, request.data.dms_document_id, operation.data)) {
      return unconfirmed;
    }
    try {
      revalidatePath(`/admin/hr/recruitment/candidates/record/${candidate.data}`);
    } catch {
      return { success: true, data: receipt.data, refreshPending: true };
    }
    return { success: true, data: receipt.data };
  } catch {
    return dispatched ? unconfirmed : { success: false, uncertain: false, error: "Document linking is temporarily unavailable." };
  }
}

export async function verifyCandidateDocument(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_candidate_documents").update({ verification_status: "verified" }).eq("id", id).is("deleted_at", null).select("id").single();
    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (err) {
    logger.error("verifyCandidateDocument error", err);
    return { success: false, error: "Failed to verify document" };
  }
}

export async function archiveCandidateDocument(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_candidate_documents").update({ deleted_at: new Date().toISOString(), deleted_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (err) {
    logger.error("archiveCandidateDocument error", err);
    return { success: false, error: "Failed to archive document" };
  }
}

// ============================================================================
// Interviews
// ============================================================================

const INT_JOINS = [
  "candidate:hr_candidates(id,candidate_code,full_name_en)",
  "interviewer:user_profiles!hr_interviews_interviewer_id_fkey(id,full_name_en:full_name)",
  "requisition:hr_job_requisitions(id,requisition_code,requisition_title)",
].join(",");

export async function listCandidateInterviews(candidateId: number): Promise<ActionResult<InterviewRow[]>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_interviews")
      .select(`*,${INT_JOINS}`)
      .eq("candidate_id", candidateId)
      .is("deleted_at", null)
      .order("interview_datetime", { ascending: false });
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []) as unknown as InterviewRow[] };
  } catch (err) {
    logger.error("listCandidateInterviews error", err);
    return { success: false, error: "Failed to list interviews" };
  }
}

export async function listGlobalInterviews(
  params?: Partial<z.infer<typeof recruitmentListParamsSchema>>
): Promise<ActionResult<{ rows: InterviewRow[]; totalCount: number; page: number; pageSize: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = recruitmentListParamsSchema.safeParse(params ?? {});
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
    const { status, interviewerId, page, pageSize } = parsed.data;

    const supabase = await createClient();
    let query = supabase.from("hr_interviews").select(`*,${INT_JOINS}`, { count: "exact" }).is("deleted_at", null);
    if (status) query = query.eq("interview_status", status);
    if (interviewerId) query = query.eq("interviewer_id", interviewerId);

    const from = (page - 1) * pageSize;
    const { data, error, count } = await query.order("interview_datetime", { ascending: false }).range(from, from + pageSize - 1);
    if (error) return { success: false, error: error.message };
    return { success: true, data: { rows: (data ?? []) as unknown as InterviewRow[], totalCount: count ?? 0, page, pageSize } };
  } catch (err) {
    logger.error("listGlobalInterviews error", err);
    return { success: false, error: "Failed to list interviews" };
  }
}

export async function createInterview(candidateId: number, input: z.infer<typeof interviewCreateSchema>): Promise<ActionResult<{ id: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = interviewCreateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: candidate } = await supabase.from("hr_candidates").select("candidate_code, full_name_en").eq("id", candidateId).is("deleted_at", null).single();
    if (!candidate) return { success: false, error: "Candidate not found" };

    const { data: rec, error } = await supabase
      .from("hr_interviews")
      .insert({ candidate_id: candidateId, ...parsed.data, created_by: ctx.profile?.id ?? null, updated_by: ctx.profile?.id ?? null })
      .select("id")
      .single();
    if (error || !rec) return { success: false, error: error?.message ?? "Insert failed" };

    await recruitmentAuditLog({ action: "create", entity_name: "hr_interviews", entity_id: rec.id, candidate_id: candidateId, candidate_code: candidate.candidate_code ?? undefined, candidate_name: candidate.full_name_en, extra: { action_type: "interview_scheduled", round: parsed.data.interview_round } });
    revalidatePath(`/admin/hr/recruitment/candidates/record/${candidateId}`);
    revalidatePath("/admin/hr/recruitment/interviews");
    return { success: true, data: { id: rec.id } };
  } catch (err) {
    logger.error("createInterview error", err);
    return { success: false, error: "Failed to create interview" };
  }
}

export async function updateInterview(id: number, input: z.infer<typeof interviewUpdateSchema>): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = interviewUpdateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_interviews").select("id, candidate_id").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Interview not found" };

    const { error } = await supabase.from("hr_interviews").update({ ...parsed.data, updated_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    revalidatePath(`/admin/hr/recruitment/candidates/record/${current.candidate_id}`);
    revalidatePath("/admin/hr/recruitment/interviews");
    return { success: true };
  } catch (err) {
    logger.error("updateInterview error", err);
    return { success: false, error: "Failed to update interview" };
  }
}

export async function archiveInterview(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_interviews").update({ deleted_at: new Date().toISOString(), deleted_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };
    revalidatePath("/admin/hr/recruitment/interviews");
    return { success: true };
  } catch (err) {
    logger.error("archiveInterview error", err);
    return { success: false, error: "Failed to archive interview" };
  }
}

export async function completeInterview(id: number, input: z.infer<typeof interviewCompleteSchema>): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = interviewCompleteSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_interviews").select("id, candidate_id").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Interview not found" };

    const { error } = await supabase.from("hr_interviews").update({ interview_status: "completed", ...parsed.data, updated_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "update", entity_name: "hr_interviews", entity_id: id, candidate_id: current.candidate_id, extra: { action_type: "interview_completed", result: parsed.data.result } });
    revalidatePath(`/admin/hr/recruitment/candidates/record/${current.candidate_id}`);
    revalidatePath("/admin/hr/recruitment/interviews");
    return { success: true };
  } catch (err) {
    logger.error("completeInterview error", err);
    return { success: false, error: "Failed to complete interview" };
  }
}

export async function cancelInterview(id: number, reason: string): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_interviews").select("id, candidate_id").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Interview not found" };

    const { error } = await supabase.from("hr_interviews").update({ interview_status: "cancelled", next_step: reason, updated_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    revalidatePath(`/admin/hr/recruitment/candidates/record/${current.candidate_id}`);
    revalidatePath("/admin/hr/recruitment/interviews");
    return { success: true };
  } catch (err) {
    logger.error("cancelInterview error", err);
    return { success: false, error: "Failed to cancel interview" };
  }
}

// ============================================================================
// Offers
// ============================================================================

const OFFER_JOINS = [
  "candidate:hr_candidates(id,candidate_code,full_name_en)",
  "department:departments(id,department_name_en)",
  "designation:designations(id,designation_name_en)",
  "employment_type:hr_employment_types(id,name_en)",
].join(",");

export async function listCandidateOffers(candidateId: number): Promise<ActionResult<OfferRow[]>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_offers")
      .select(`*,${OFFER_JOINS}`)
      .eq("candidate_id", candidateId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false });
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []) as unknown as OfferRow[] };
  } catch (err) {
    logger.error("listCandidateOffers error", err);
    return { success: false, error: "Failed to list offers" };
  }
}

export async function listGlobalOffers(
  params?: Partial<z.infer<typeof recruitmentListParamsSchema>>
): Promise<ActionResult<{ rows: OfferRow[]; totalCount: number; page: number; pageSize: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = recruitmentListParamsSchema.safeParse(params ?? {});
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
    const { status, page, pageSize } = parsed.data;

    const supabase = await createClient();
    let query = supabase.from("hr_offers").select(`*,${OFFER_JOINS}`, { count: "exact" }).is("deleted_at", null);
    if (status) query = query.eq("offer_status", status);

    const from = (page - 1) * pageSize;
    const { data, error, count } = await query.order("created_at", { ascending: false }).range(from, from + pageSize - 1);
    if (error) return { success: false, error: error.message };
    return { success: true, data: { rows: (data ?? []) as unknown as OfferRow[], totalCount: count ?? 0, page, pageSize } };
  } catch (err) {
    logger.error("listGlobalOffers error", err);
    return { success: false, error: "Failed to list offers" };
  }
}

export async function createOffer(candidateId: number, input: z.infer<typeof offerCreateSchema>): Promise<ActionResult<{ id: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = offerCreateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: candidate } = await supabase.from("hr_candidates").select("candidate_code, full_name_en,requisition_id").eq("id", candidateId).is("deleted_at", null).single();
    if (!candidate) return { success: false, error: "Candidate not found" };
    // Candidate offer dialogs do not choose an owner: inherit the authorized
    // requisition, never default a branch-scoped offer to an unscoped record.
    const scope=await getRecruitmentSalaryAccess(candidate.requisition_id);
    if(!scope.success||!scope.data)return {success:false,error:scope.error??'Candidate scope unavailable'};
    const offerScope={requisition_id:parsed.data.requisition_id??candidate.requisition_id,
      owner_company_id:parsed.data.owner_company_id??scope.data.companyId,
      branch_id:parsed.data.branch_id??scope.data.branchId};

    const { data: rec, error } = await supabase
      .from("hr_offers")
      .insert({ candidate_id: candidateId, ...parsed.data, ...offerScope, created_by: ctx.profile?.id ?? null, updated_by: ctx.profile?.id ?? null })
      .select("id")
      .single();
    if (error || !rec) return { success: false, error: error?.message ?? "Insert failed" };

    await recruitmentAuditLog({ action: "create", entity_name: "hr_offers", entity_id: rec.id, candidate_id: candidateId, candidate_code: candidate.candidate_code ?? undefined, candidate_name: candidate.full_name_en, extra: { action_type: "offer_created" } });
    revalidatePath(`/admin/hr/recruitment/candidates/record/${candidateId}`);
    revalidatePath("/admin/hr/recruitment/offers");
    return { success: true, data: { id: rec.id } };
  } catch (err) {
    logger.error("createOffer error", err);
    return { success: false, error: "Failed to create offer" };
  }
}

export async function updateOffer(id: number, input: z.infer<typeof offerUpdateSchema>): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = offerUpdateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_offers").select("id, candidate_id").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Offer not found" };

    const { error } = await supabase.from("hr_offers").update({ ...parsed.data, updated_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    revalidatePath(`/admin/hr/recruitment/candidates/record/${current.candidate_id}`);
    revalidatePath("/admin/hr/recruitment/offers");
    return { success: true };
  } catch (err) {
    logger.error("updateOffer error", err);
    return { success: false, error: "Failed to update offer" };
  }
}

export async function archiveOffer(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_offers").update({ deleted_at: new Date().toISOString(), deleted_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };
    revalidatePath("/admin/hr/recruitment/offers");
    return { success: true };
  } catch (err) {
    logger.error("archiveOffer error", err);
    return { success: false, error: "Failed to archive offer" };
  }
}

export async function changeOfferStatus(id: number, status: string, notes?: string): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const validStatuses = ["draft", "pending_approval", "approved", "sent", "accepted", "rejected", "withdrawn", "expired", "cancelled"];
    if (!validStatuses.includes(status)) return { success: false, error: "Invalid status" };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_offers").select("id, candidate_id, offer_status").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Offer not found" };

    const updatePayload: Record<string, unknown> = { offer_status: status, updated_by: ctx.profile?.id ?? null };
    if (notes) updatePayload.notes = notes;
    const { error } = await supabase.from("hr_offers").update(updatePayload).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "update", entity_name: "hr_offers", entity_id: id, candidate_id: current.candidate_id, extra: { action_type: `offer_${status}`, old_status: current.offer_status, new_status: status } });
    revalidatePath(`/admin/hr/recruitment/candidates/record/${current.candidate_id}`);
    revalidatePath("/admin/hr/recruitment/offers");
    return { success: true };
  } catch (err) {
    logger.error("changeOfferStatus error", err);
    return { success: false, error: "Failed to change offer status" };
  }
}

export async function acceptOffer(id: number) { return changeOfferStatus(id, "accepted"); }
export async function rejectOffer(id: number, reason: string) { return changeOfferStatus(id, "rejected", reason); }
export async function withdrawOffer(id: number, reason: string) { return changeOfferStatus(id, "withdrawn", reason); }

// ============================================================================
// Onboarding Tasks
// ============================================================================

const TASK_JOINS = [
  "candidate:hr_candidates(id,candidate_code,full_name_en)",
  "assigned_user:user_profiles!hr_onboarding_tasks_assigned_to_fkey(id,full_name_en:full_name)",
].join(",");

export async function listCandidateOnboardingTasks(candidateId: number): Promise<ActionResult<OnboardingTaskRow[]>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_onboarding_tasks")
      .select(`*,${TASK_JOINS}`)
      .eq("candidate_id", candidateId)
      .is("deleted_at", null)
      .order("created_at", { ascending: true });
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []) as unknown as OnboardingTaskRow[] };
  } catch (err) {
    logger.error("listCandidateOnboardingTasks error", err);
    return { success: false, error: "Failed to list tasks" };
  }
}

export async function listEmployeeOnboardingTasks(employeeId: number): Promise<ActionResult<OnboardingTaskRow[]>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage") && !hasPermission(ctx, "hr.employees.view")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("hr_onboarding_tasks")
      .select(`*,${TASK_JOINS}`)
      .eq("employee_id", employeeId)
      .is("deleted_at", null)
      .order("created_at", { ascending: true });
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []) as unknown as OnboardingTaskRow[] };
  } catch (err) {
    logger.error("listEmployeeOnboardingTasks error", err);
    return { success: false, error: "Failed to list tasks" };
  }
}

export async function listGlobalOnboardingTasks(
  params?: Partial<z.infer<typeof recruitmentListParamsSchema>>
): Promise<ActionResult<{ rows: OnboardingTaskRow[]; totalCount: number; page: number; pageSize: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = recruitmentListParamsSchema.safeParse(params ?? {});
    if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
    const { status, assignedTo, page, pageSize } = parsed.data;

    const supabase = await createClient();
    let query = supabase.from("hr_onboarding_tasks").select(`*,${TASK_JOINS}`, { count: "exact" }).is("deleted_at", null);
    if (status) query = query.eq("task_status", status);
    if (assignedTo) query = query.eq("assigned_to", assignedTo);

    const from = (page - 1) * pageSize;
    const { data, error, count } = await query.order("due_date", { ascending: true, nullsFirst: false }).range(from, from + pageSize - 1);
    if (error) return { success: false, error: error.message };
    return { success: true, data: { rows: (data ?? []) as unknown as OnboardingTaskRow[], totalCount: count ?? 0, page, pageSize } };
  } catch (err) {
    logger.error("listGlobalOnboardingTasks error", err);
    return { success: false, error: "Failed to list tasks" };
  }
}

export async function createOnboardingTask(input: z.infer<typeof onboardingTaskCreateSchema>): Promise<ActionResult<{ id: number }>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = onboardingTaskCreateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: rec, error } = await supabase
      .from("hr_onboarding_tasks")
      .insert({ ...parsed.data, created_by: ctx.profile?.id ?? null, updated_by: ctx.profile?.id ?? null })
      .select("id")
      .single();
    if (error || !rec) return { success: false, error: error?.message ?? "Insert failed" };

    await recruitmentAuditLog({ action: "create", entity_name: "hr_onboarding_tasks", entity_id: rec.id, candidate_id: parsed.data.candidate_id ?? undefined, employee_id: parsed.data.employee_id ?? undefined, extra: { action_type: "onboarding_task_created", task_title: parsed.data.task_title } });
    revalidatePath("/admin/hr/recruitment/onboarding");
    return { success: true, data: { id: rec.id } };
  } catch (err) {
    logger.error("createOnboardingTask error", err);
    return { success: false, error: "Failed to create task" };
  }
}

export async function updateOnboardingTask(id: number, input: z.infer<typeof onboardingTaskUpdateSchema>): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const parsed = onboardingTaskUpdateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_onboarding_tasks").select("id, candidate_id, employee_id").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Task not found" };

    const { error } = await supabase.from("hr_onboarding_tasks").update({ ...parsed.data, updated_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    revalidatePath("/admin/hr/recruitment/onboarding");
    return { success: true };
  } catch (err) {
    logger.error("updateOnboardingTask error", err);
    return { success: false, error: "Failed to update task" };
  }
}

export async function completeOnboardingTask(id: number, notes?: string): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data: current } = await supabase.from("hr_onboarding_tasks").select("id, candidate_id, employee_id, task_title").eq("id", id).is("deleted_at", null).single();
    if (!current) return { success: false, error: "Task not found" };

    const updatePayload: Record<string, unknown> = { task_status: "completed", completed_by: ctx.profile?.id ?? null, completed_at: new Date().toISOString(), updated_by: ctx.profile?.id ?? null };
    if (notes) updatePayload.notes = notes;
    const { error } = await supabase.from("hr_onboarding_tasks").update(updatePayload).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };

    await recruitmentAuditLog({ action: "update", entity_name: "hr_onboarding_tasks", entity_id: id, candidate_id: current.candidate_id ?? undefined, employee_id: current.employee_id ?? undefined, extra: { action_type: "onboarding_task_completed", task_title: current.task_title } });
    revalidatePath("/admin/hr/recruitment/onboarding");
    return { success: true };
  } catch (err) {
    logger.error("completeOnboardingTask error", err);
    return { success: false, error: "Failed to complete task" };
  }
}

export async function blockOnboardingTask(id: number, reason: string): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_onboarding_tasks").update({ task_status: "blocked", notes: reason, updated_by: ctx.profile?.id ?? null }).eq("id", id).is("deleted_at", null).select("id").single();
    if (error) return { success: false, error: error.message };
    revalidatePath("/admin/hr/recruitment/onboarding");
    return { success: true };
  } catch (err) {
    logger.error("blockOnboardingTask error", err);
    return { success: false, error: "Failed to block task" };
  }
}

export async function markOnboardingTaskNotApplicable(id: number, reason: string): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_onboarding_tasks").update({ task_status: "not_applicable", notes: reason, updated_by: ctx.profile?.id ?? null }).eq("id", id).is("deleted_at", null).select("id").single();
    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (err) {
    logger.error("markOnboardingTaskNotApplicable error", err);
    return { success: false, error: "Failed to mark task not applicable" };
  }
}

export async function archiveOnboardingTask(id: number): Promise<ActionResult<void>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("hr_onboarding_tasks").update({ deleted_at: new Date().toISOString(), deleted_by: ctx.profile?.id ?? null }).eq("id", id).select("id").single();
    if (error) return { success: false, error: error.message };
    return { success: true };
  } catch (err) {
    logger.error("archiveOnboardingTask error", err);
    return { success: false, error: "Failed to archive task" };
  }
}

// ============================================================================
// Candidate Conversion
// ============================================================================

async function convertedEmployeeId(ctx: Awaited<ReturnType<typeof getAuthContext>>, candidateId: number) {
  if (!canBrowseEmployees(ctx)) return null;
  const db = await createClient();
  const {data, error} = await db.from("employee_recruitment_links")
    .select("candidate_id,employee_id,employee:employees!inner(id,owner_company_id,branch_id,reporting_manager_id)")
    .eq("candidate_id", candidateId).is("employee.deleted_at", null).maybeSingle();
  if (error && error.code !== "42501") throw new Error("Conversion link unavailable");
  if (error || !data) return null;
  const link = z.object({
    candidate_id: z.literal(candidateId), employee_id: recruitmentId,
    employee: z.object({id: recruitmentId, owner_company_id: recruitmentId,
      branch_id: recruitmentId.nullable(), reporting_manager_id: recruitmentId.nullable()}),
  }).parse(data);
  if (link.employee.id !== link.employee_id) return null;
  const needsLink = ctx.roleAssignments?.some(a => a.permissionCodes.some(code => code.endsWith(".self") || code.endsWith(".team")));
  const linked = needsLink ? await getLinkedEmployeeId(ctx) : null;
  return employeeAccessFromSubject(ctx, link.employee, linked) ? link.employee_id : null;
}

export async function prepareCandidateEmployeeConversion(candidateId: number): Promise<ActionResult<CandidateConversionPreparation & {convertedEmployeeId?: number | null}>> {
  try {
    if(!recruitmentId.safeParse(candidateId).success)return {success:false,error:'Invalid candidate.'};
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const {data,error}=await supabase.rpc('prepare_numbered_candidate_conversion',{p_candidate:candidateId});
    const parsed=candidateConversionPreparationSchema.safeParse(data);
    if(error||!parsed.success||parsed.data.candidate.id!==candidateId)return {success:false,error:'Unable to verify candidate conversion sources.'};
    if (parsed.data.already_converted) {
      const employeeId = await convertedEmployeeId(ctx, candidateId);
      return {success: true, data: {...parsed.data, convertedEmployeeId: employeeId}};
    }
    return {success:true,data:parsed.data};
  } catch (err) {
    logger.error("prepareCandidateEmployeeConversion error", err);
    return { success: false, error: "Failed to prepare conversion" };
  }
}

export async function convertCandidateToEmployee(
  candidateId: number,
  input: CandidateConversionInput, contract?: WorkspaceSaveContract
): Promise<RecruitmentMutationResult<CandidateConversionReceipt>> {
  try {
    const parsed=candidateConversionInputSchema.safeParse(input);
    const identity=candidateConversionContractSchema.safeParse(contract);
    if(!recruitmentId.safeParse(candidateId).success||!parsed.success||!identity.success)return {success:false,error:'Review all required employee values and reopen the candidate if its reviewed revision is missing.'};
    const ctx = await getAuthContext();
    if (!canCreateRecruitmentDestination(ctx,parsed.data.owner_company_id,parsed.data.branch_id,true)) {
      return { success: false, error: "Requires numbering generation, scoped recruitment management, and employee creation, read, and management permissions." };
    }
    const result=await saveNumberedRecruitment('conversion',parsed.data,identity.data,candidateId);
    if(result.success)try{revalidatePath('/admin/hr/employees');revalidatePath('/admin/hr/recruitment/candidates');revalidatePath(`/admin/hr/recruitment/candidates/record/${candidateId}`);}catch{/* Committed history is not a cache failure. */}
    return result;
  } catch {
    return { success: false, error: "Unable to authorize candidate conversion." };
  }
}

export async function getEmployeeRecruitmentLink(employeeId: number): Promise<ActionResult<RecruitmentLinkRow | null>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage") && !hasPermission(ctx, "hr.employees.view")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("employee_recruitment_links")
      .select("*,candidate:hr_candidates(id,candidate_code,full_name_en),requisition:hr_job_requisitions(id,requisition_code,requisition_title)")
      .eq("employee_id", employeeId)
      .single();
    if (error) return { success: true, data: null };
    return { success: true, data: data as unknown as RecruitmentLinkRow };
  } catch (err) {
    logger.error("getEmployeeRecruitmentLink error", err);
    return { success: false, error: "Failed to get recruitment link" };
  }
}

// ============================================================================
// Summary
// ============================================================================

export async function getRecruitmentSummary(): Promise<ActionResult<RecruitmentSummary>> {
  return readRecruitmentSummary({});
}

export async function getCandidateSummary(candidateId: number): Promise<ActionResult<{
  candidate: CandidateRow | null;
  interview_count: number;
  offer_count: number;
  document_count: number;
  onboarding_task_count: number;
  pending_task_count: number;
}>> {
  try {
    const ctx = await getAuthContext();
    if (!hasPermission(ctx, "hr.recruitment.view") && !hasPermission(ctx, "hr.recruitment.manage")) {
      return { success: false, error: "Permission denied" };
    }
    const supabase = await createClient();
    const [candRes, intRes, offerRes, docRes, taskRes] = await Promise.all([
      supabase.from("hr_candidates").select(`*,${CAND_JOINS}`).eq("id", candidateId).is("deleted_at", null).single(),
      supabase.from("hr_interviews").select("id", { count: "exact" }).eq("candidate_id", candidateId).is("deleted_at", null),
      supabase.from("hr_offers").select("id", { count: "exact" }).eq("candidate_id", candidateId).is("deleted_at", null),
      supabase.from("hr_candidate_documents").select("id", { count: "exact" }).eq("candidate_id", candidateId).is("deleted_at", null),
      supabase.from("hr_onboarding_tasks").select("task_status").eq("candidate_id", candidateId).is("deleted_at", null),
    ]);

    const tasks = Array.isArray(taskRes.data) ? taskRes.data : [];
    return {
      success: true,
      data: {
        candidate: candRes.data as unknown as CandidateRow | null,
        interview_count: intRes.count ?? 0,
        offer_count: offerRes.count ?? 0,
        document_count: docRes.count ?? 0,
        onboarding_task_count: tasks.length,
        pending_task_count: tasks.filter((t) => t.task_status === "pending" || t.task_status === "in_progress").length,
      },
    };
  } catch (err) {
    logger.error("getCandidateSummary error", err);
    return { success: false, error: "Failed to get candidate summary" };
  }
}
