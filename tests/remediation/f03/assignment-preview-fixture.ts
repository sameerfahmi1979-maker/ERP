import { vi } from "vitest";
import type { AssignmentPreviewInput } from "@/server/actions/users/assignment-preview";

export const getAssignmentPreview = vi.fn(async (change: AssignmentPreviewInput) => ({
  success: true,
  data: (change.kind === "assign" ? change.branch_ids : [101]).map(branch_id => ({
    branch_id, owner_company_id: change.kind === "assign" ? change.owner_company_id : 10,
    before: change.kind === "revoke" ? 2 : 0, after: change.user_profile_id === null ? 0 : 1,
    active: change.user_profile_id !== null, globalAdminBefore: false, globalAdminAfter: false,
    added: change.kind === "assign" && change.user_profile_id !== null ?
      [{permission_code:"hr.medical.view",permission_name:"Read records",module_code:"hr"}] : [],
    potential: change.user_profile_id === null ?
      [{permission_code:"hr.banking.view",permission_name:"Read banking",module_code:"hr"}] : [],
    removed: change.kind === "revoke" ?
      [{permission_code:"hr.payroll.view",permission_name:"Read payroll",module_code:"hr"}] : [],
    retained: change.kind === "revoke" ?
      [{permission_code:"hr.view",permission_name:"View HR",module_code:"hr"}] : [],
  })),
}));
