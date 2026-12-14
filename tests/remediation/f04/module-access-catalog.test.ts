import { describe, expect, it } from "vitest";
import { permissions } from "../../../docs/security/administrator-capabilities.json";
import { currentModulePreset, moduleAccessPreview, modulePresetLevels, routineDependencyChanges,
  type ModuleAccessRow } from "@/lib/rbac/module-access";

// Active public.permissions action_code snapshot plus the autonomous catalog migration, 14 December 2026. Order by
// permission_code using C collation. No profile, assignment or record data.
const actions = `
execute prepare admin use view admin use view admin apply
generate view generate review view admin view admin manage review
scan view review view apply generate manage view generate review
view use view view manage view manage view approve upload
manage view manage view manage view manage view manage view
manage manage view view manage view manage view view admin
operate schedule admin view admin create run view admin preview
run view approve admin view create view manage autonomous_manage ai_retry ai_run
ai_supersede ai_view approve manage delete view edit manage manage manage
ocr_retry ocr_skip ocr_trigger ocr_view view manage manage create view view
view view view view view admin review run view dismiss
manage view approve admin manage manage view view_own ocr_admin manage
view admin manage manage view admin review run view view
admin view approve approve manage manage documents manage view plan
policy loan_approval custody fines_match fines_record fines_verify fines_view hse_hold workshop_hold incidents_manage
report_inspection maintenance operations_approve operations_commercial operations_manage operations_view manage manage approve view
manage view view view admin apply ai_fill ai_manage review ai_use
ai_view manage view view view manage view view view manage
view view view manage view view view manage view view
view view manage view archive create update view view view
accept manage manage view exit_settlement_accounts exit_settlement_approve exit_settlement_hr exit_settlement_pay exit_settlement_release exit_settlement_reverse
exit_settlement_view approve assist manage read prepare exception review view view
view manage view view view payroll_finance_reconcile review manage payroll_payment_reconcile payroll_payment_release
payroll_payment_reverse payroll_payslip_deliver payroll_payslip_issue payroll_payslip_view payroll_run_approve payroll_run payroll_run_policy payroll_run_submit review view
view view payroll_workshop payroll_wps_download payroll_wps_issue recovery_accounts recovery_policy recovery_review manage view
submit use manage view view workshop_labour workshop_referral view transfer approve
exception prepare review view view view audit_view export manage view
audit_view export manage view audit_view export import lock manage view
approve blacklist create deactivate delete edit export lock manage_addresses manage_bank_details
manage_compliance manage_contacts manage_documents manage_licenses manage_relationships manage_services manage_tax manage_types override_duplicate print
verify_bank_details view view_audit view_bank_details audit_view export manage view audit_view export
manage view admin dismiss manage manage view view manage manage
view view generate lock manage preview view view manage view
retry revoke view manage view view view override cp_manage email
export view manage pdf_approve pdf_generate pdf_view_history publish run sf_manage schedule_manage
schedule_view approve use sign approve admin view manage view manage
manage test view view manage view manage manage test view
manage view approve fuel purchase approve request setup stock supply_value
create delete manage assign manage update view assess finance_intake manage_jobs
release_job labour_approve labour_cost labour_record outside_manage recovery_intake view
`.trim().split(/\s+/);
const catalog: ModuleAccessRow[] = [...permissions]
  .sort((a,b) => a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
  .map(({code, module, scope}, i) => ({
    id: i + 1, permission_code: code, permission_name: code, action_code: actions[i],
    module_code: module.toLowerCase(), source_module_code: module, administrator_scope: scope,
    is_active: true, assigned: false, lock: null, inherited: false,
  }));

// Deliberately unavailable levels have no distinct routine capability. Never
// copy a lower level, grant a held right or infer an approval to fill a gap.
const viewer = ["none", "viewer"];
const operator = [...viewer, "user"];
const configuration = [...viewer, "admin"];
const levels: Record<string, string[]> = {
  ai: [], audit: [], branches: configuration, branding: configuration, common_md: configuration,
  dashboard: viewer, dms: [...operator, "manager", "admin"], erp: [], finance: [], fleet: viewer,
  hr: [...operator, "admin"], hse: viewer, inventory: viewer, master_data: [...operator, "admin"],
  notifications: operator, numbering: configuration, operations: viewer, organizations: configuration,
  outputs: viewer, parties: configuration, permissions: [], procurement: viewer, rental: viewer,
  reports: operator, roles: [], settings: viewer, users: [], workshop: viewer,
};
const moduleRows = (module: string) => catalog.filter(row => row.module_code === module);

describe("live permission catalogue compatibility", () => {
  it("covers every registered code and case-folded module", () => {
    expect(catalog).toHaveLength(398);
    expect(actions).toHaveLength(catalog.length);
    expect(new Set(catalog.map(r => r.module_code))).toEqual(new Set(Object.keys(levels)));
    expect(catalog.filter(row => row.administrator_scope === "held")).toHaveLength(86);
  });

  it.each(Object.entries(levels))("checks every level and retained exception in %s", (module, allowed) => {
    const rows = moduleRows(module);
    for (const {id, label} of modulePresetLevels) {
      const draft = moduleAccessPreview(id, rows, true, true);
      expect(draft.reason === null).toBe(allowed.includes(id));
      if (!allowed.includes(id)) {
        expect(draft.changes).toEqual([]);
        expect(draft.reason).toBeTruthy();
        continue;
      }
      expect(draft.changes.length > 0).toBe(id !== "none");
      const after = rows.map((row, i) => ({ ...row, assigned: draft.items[i].proposed === true }));
      expect(currentModulePreset(after, true)).toBe(label);
      expect(moduleAccessPreview(id, after, true, true).changes).toEqual([]);
      for (const change of draft.changes) {
        const row = rows.find(row => row.id === change.id)!;
        expect(row.administrator_scope).toBe(draft.scope);
        expect(row.permission_code).not.toMatch(/\.(?:payroll|medical|banking|confidential|approve|export|download|delete|archive|share_external|sensitive_fields|secrets|agents|self|team|manage_security|view_bank_details)(\.|$)/);
        expect(row.permission_code).not.toMatch(/^dms\.documents\.view\./);
      }
      const allAssigned = rows.map(row => ({ ...row, assigned: true }));
      const reducing = moduleAccessPreview(id, allAssigned, true, true);
      expect(reducing.changes.every(change => draft.items.find(item => item.id === change.id)?.proposed === false)).toBe(true);
      if (draft.scope !== "branch") {
        expect(moduleAccessPreview(id, rows, true, false).changes).toEqual([]);
        expect(moduleAccessPreview(id, allAssigned, true, false).changes).toEqual([]);
      }
      if (draft.reviewItems.length) {
        const basic = moduleAccessPreview(id, rows, false, true);
        for (const reviewed of draft.reviewItems) {
          expect(basic.changes.some(change => change.id === reviewed.id)).toBe(false);
          expect(draft.changes.some(change => change.id === reviewed.id)).toBe(true);
        }
      }
    }
  });

  it("adds each necessary read once and rejects conflicting, protected or missing prerequisites", () => {
    const rows = moduleRows("hr");
    const get = (code: string) => rows.find(row => row.permission_code === code)!;
    const read = get("hr.employees.view");
    const requests = ["hr.employees.create", "hr.employees.update"]
      .map(code => ({ id: get(code).id, assigned: true, expectedAssigned: false }));
    const proposal = routineDependencyChanges(rows, requests);
    expect(proposal.dependencies).toEqual(["hr.employees.view"]);
    expect(proposal.changes).toEqual([...requests, { id: read.id, assigned: true, expectedAssigned: false }]);
    const without = rows.filter(row => row !== read);
    for (const patch of [{lock:"protected"}, {inherited:true}, {is_active:false}, {administrator_scope:"held"},
      {action_code:"unknown"}, {source_module_code:"other"}]) {
      const result = routineDependencyChanges([...without, {...read, ...patch}], requests);
      expect(result.changes).toEqual([]);
      expect(result.reason).toBeTruthy();
    }
    expect(routineDependencyChanges(without, requests).changes).toEqual([]);
    const saved = [...without, {...read, assigned:true}];
    expect(routineDependencyChanges(saved, requests).changes).toEqual(requests);
    expect(routineDependencyChanges(saved, [...requests, {id:read.id, assigned:false, expectedAssigned:true}]).changes).toEqual([]);
    const manual = [{id:get("hr.medical.manage").id, assigned:true, expectedAssigned:false}];
    expect(routineDependencyChanges(rows, manual).changes).toEqual(manual);
    expect(routineDependencyChanges([...rows, ...moduleRows("dms")], requests).changes).toEqual([]);
  });
});
