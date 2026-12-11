import "server-only";
import {getReadAuthContext} from "./read-context";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { type AuthContext } from "@/lib/rbac/check";
import { hasAssignmentInScope, hasPermissionInScope, isGlobalAdmin } from "@/lib/rbac/scope";
import { canBrowseEmployees, employeeAccessFromSubject, getLinkedEmployeeId } from "@/lib/rbac/employee-access";
import { EMPLOYEE_PUBLIC_FIELDS } from "@/lib/hr/employee-public-fields";
import { literalContains } from "@/lib/reads/search";
import type { ActionResult, EmployeeListRow } from "@/server/actions/hr/employees";

export const employeeReadSchema = z.object({
  search: z.string().max(200).optional(),
  ownerCompanyId: z.number().int().positive().optional(), branchId: z.number().int().positive().optional(),
  departmentId: z.number().int().positive().optional(), designationId: z.number().int().positive().optional(),
  employeeCategoryId: z.number().int().positive().optional(), employmentTypeId: z.number().int().positive().optional(),
  employeeStatus: z.string().max(40).optional(), nationalityId: z.number().int().positive().optional(),
  quality: z.enum(['legacy-category','missing-emergency']).optional(),
  primaryWorkSiteId: z.number().int().positive().optional(),
  page: z.number().int().min(1).max(100000).default(1), pageSize: z.number().int().min(1).max(100).default(25),
  sortKey: z.enum(["employee_code","full_name_en","nationality","department","designation","employee_status","company"]).default("employee_code"),
  sortDir: z.enum(["asc","desc"]).default("asc"),
}).strict();
export type EmployeeReadParams = z.input<typeof employeeReadSchema>;
export type EmployeeRegisterRow = Pick<EmployeeListRow, "id" | "employee_code" | "full_name_en" | "full_name_ar" | "employee_status" | "workspace_revision"> & {
  nationality: { name_en: string } | null;
  owner_company: { company_code: string } | null;
  department: { department_name_en: string } | null;
  designation: { designation_name_en: string } | null;
  actions: { edit: boolean; archive: boolean };
};
export type EmployeeReadPage = {rows:EmployeeRegisterRow[];totalCount:number;page:number;pageSize:number;updatedAt:number};
const orderColumns = {employee_code:"employee_code",full_name_en:"full_name_en",nationality:"nationality(name_en)",department:"department(department_name_en)",designation:"designation(designation_name_en)",employee_status:"employee_status",company:"owner_company(company_code)"};
const fields = "id,employee_code,full_name_en,full_name_ar,employee_status,workspace_revision,owner_company_id,branch_id";
const joins = "nationality:countries(name_en),owner_company:owner_companies!employees_owner_company_id_fkey(company_code),department:departments(department_name_en),designation:designations(designation_name_en)";
const employeeScope = z.object({ owner_company_id: z.int().positive(), branch_id: z.int().positive().nullable() });
const employeeSubject = employeeScope.extend({ id: z.int().positive(), reporting_manager_id: z.int().positive().nullable() });

type RegisterSelection = Omit<EmployeeRegisterRow, "actions"> & z.infer<typeof employeeScope>;

function registerRow(ctx: AuthContext, row: RegisterSelection): EmployeeRegisterRow {
  const scope = employeeScope.safeParse(row);
  const allows = (...codes: string[]) => scope.success && hasAssignmentInScope(ctx, scope.data.owner_company_id, scope.data.branch_id, assignment =>
    assignment.roleCode === "system_admin" || assignment.roleCode === "group_admin" ||
    (["hr.employees.view", "hr.employee_profile.view"].some(code => assignment.permissionCodes.includes(code)) &&
      codes.every(code => assignment.permissionCodes.includes(code))));
  const edit = allows("hr.employees.update");
  // f11_archive_employee requires both the archive grant and write scope on this employee.
  const archive = allows("hr.employees.archive", "hr.employees.update") || allows("hr.employees.archive", "hr.employee_profile.manage");
  return {
    id: row.id, employee_code: row.employee_code, full_name_en: row.full_name_en, full_name_ar: row.full_name_ar,
    employee_status: row.employee_status, workspace_revision: row.workspace_revision, nationality: row.nationality,
    owner_company: row.owner_company, department: row.department, designation: row.designation,
    actions: { edit, archive },
  };
}

/** Context may only come from a current server request; never from client parameters or a shared cache. */
export async function readEmployees(params: EmployeeReadParams = {}, context?: AuthContext): Promise<ActionResult<EmployeeReadPage>> {
  try {
    const ctx=context ?? await getReadAuthContext();
    if(!canBrowseEmployees(ctx)) return {success:false,error:"Permission denied"};
    const parsed=employeeReadSchema.safeParse(params);
    if(!parsed.success) return {success:false,error:"Invalid employee search or page"};
    const p=parsed.data;
    const db=await createClient();
    let query=db.from("employees").select(`${fields},${joins}`,{count:"exact"}).is("deleted_at",null);
    const searchFilter=p.search?.trim()? ["employee_code","full_name_en","full_name_ar","known_name","mobile_number","personal_email"].map(c=>`${c}.ilike.${literalContains(p.search!.trim())}`).join(","):null;
    const qualityFilter=p.quality==='missing-emergency'?'emergency_contact_name.is.null,emergency_contact_name.eq."",emergency_contact_mobile.is.null,emergency_contact_mobile.eq.""':null;
    // One explicit AND tree avoids ambiguity when both filters contain ORs.
    if(searchFilter&&qualityFilter)query=query.or(`and(or(${searchFilter}),or(${qualityFilter}))`);
    else if(searchFilter||qualityFilter)query=query.or((searchFilter||qualityFilter)!);
    const filters={owner_company_id:p.ownerCompanyId,branch_id:p.branchId,department_id:p.departmentId,designation_id:p.designationId,employee_category_id:p.employeeCategoryId,employment_type_id:p.employmentTypeId,employee_status:p.employeeStatus,nationality_id:p.nationalityId,primary_work_site_id:p.primaryWorkSiteId};
    for(const [column,value] of Object.entries(filters))if(value!==undefined)query=query.eq(column,value);
    if(p.quality==='legacy-category')query=query.is('employee_category_id',null);
    const from=(p.page-1)*p.pageSize;
    const {data,error,count}=await query.order(orderColumns[p.sortKey],{ascending:p.sortDir==="asc",nullsFirst:false}).order("id",{ascending:true}).range(from,from+p.pageSize-1);
    if(error || count===null || !Number.isSafeInteger(count) || count<0 || !Array.isArray(data) || data.length!==Math.min(p.pageSize,Math.max(0,count-from))) return {success:false,error:"Employees could not be loaded. Please retry."};
    return {success:true,data:{rows:(data as unknown as RegisterSelection[]).map(row => registerRow(ctx, row)),totalCount:count,page:p.page,pageSize:p.pageSize,updatedAt:Date.now()}};
  } catch {return {success:false,error:"Employees could not be loaded. Please retry."};}
}

const dossierJoins = [
  "nationality:countries(id,name_en)",
  "owner_company:owner_companies!employees_owner_company_id_fkey(id,legal_name_en,company_code)",
  "branch:branches(id,branch_name_en,branch_code)",
  "department:departments(id,department_name_en)",
  "designation:designations(id,designation_name_en)",
  "employee_category:hr_employee_categories(id,name_en)",
  "employment_type:hr_employment_types(id,name_en)",
  "primary_work_site:work_sites(id,site_name)",
  "mohre_establishment:hr_mohre_establishments!employees_mohre_establishment_id_fkey(id,establishment_name,establishment_number)",
].join(",");

const bloodGroup = z.enum(["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"]).nullable();

type EmployeeDossierRead =
  | { status: "available"; employee: EmployeeListRow; authContext: AuthContext; canEdit: boolean }
  | { status: "access-denied" | "unavailable" | "retryable" };

async function readMedicalField(db: Awaited<ReturnType<typeof createClient>>, employeeId: number): Promise<Pick<EmployeeListRow, "blood_group" | "medical_field_unavailable">> {
  try {
    const result = await db.rpc("f03_employee_blood_group", { employee_id: employeeId });
    const value = bloodGroup.safeParse(result.data);
    if (!result.error && value.success) return { blood_group: value.data };
  } catch { /* The authorized non-medical profile can still open. */ }
  return { blood_group: null, medical_field_unavailable: true };
}

/** Context, when provided, must be verified for the current server request. */
export async function readEmployeeDossier(employeeId: number, context?: AuthContext): Promise<EmployeeDossierRead> {
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) return { status: "unavailable" };
  try {
    const ctx = context ?? await getReadAuthContext();
    if (!canBrowseEmployees(ctx)) return { status: "access-denied" };
    const db = await createClient();
    const { data, error } = await db.from("employees").select(`${EMPLOYEE_PUBLIC_FIELDS},${dossierJoins}`)
      .eq("id", employeeId).is("deleted_at", null).maybeSingle();
    if (error) return { status: error.code === "42501" ? "unavailable" : "retryable" };
    if (data === null) return { status: "unavailable" };

    const subject = employeeSubject.safeParse(data);
    if (!subject.success || subject.data.id !== employeeId) return { status: "retryable" };
    const needsLink = !isGlobalAdmin(ctx) && ctx.roleAssignments?.some(assignment =>
      assignment.permissionCodes.some(code => code.endsWith(".self") || code.endsWith(".team")));
    const access = employeeAccessFromSubject(ctx, subject.data, needsLink ? await getLinkedEmployeeId(ctx) : null);
    if (!access) return { status: "unavailable" };

    const medical = access.allows("hr.medical.view") ? await readMedicalField(db, employeeId) : { blood_group: null };
    return {
      status: "available",
      employee: { ...data as unknown as Omit<EmployeeListRow, "blood_group">, ...medical },
      authContext: access.scopedContext,
      canEdit: access.allows("hr.employees.update") && hasPermissionInScope(ctx, "hr.employees.update", subject.data.owner_company_id, subject.data.branch_id),
    };
  } catch {
    return { status: "retryable" };
  }
}
