import { describe, expect, it } from "vitest";
import { permissions } from "../../../docs/security/administrator-capabilities.json";
import { bulkRoleRestriction, currentModulePreset, moduleAccessLevels, moduleAccessPreview, modulePresetLevels, type ModuleAccessRow } from "@/lib/rbac/module-access";

const row = (id: number, code: string, action = "view", patch: Partial<ModuleAccessRow> = {}): ModuleAccessRow =>
  Object.freeze({
    id, permission_code: code, permission_name: code, action_code: action,
    module_code: "dms", administrator_scope: "branch", assigned: false, inherited: false,
    is_active: true, lock: null, ...patch,
  });

const saved = Object.freeze([
  row(1, "dms.documents.view"), row(2, "dms.documents.upload", "create"),
  row(3, "dms.documents.edit", "edit"), row(4, "dms.documents.approve", "approve"),
]);

describe("module access draft review", () => {
  it("distinguishes logical levels without rounding unsupported decisions up or down", () => {
    expect(moduleAccessLevels.map(l=>l.id)).toEqual(["none","view","create","edit","approve","full"]);
    for (const [level, ids] of [
      ["none", []], ["view", [1]], ["create", [1,2]], ["edit",[1,3]], ["full",[1,2,3]],
    ] as const) {
      const result = moduleAccessPreview(level,saved);
      expect(result.reason).toBeNull();
      expect(result.changes).toEqual(ids.map(id=>({id, assigned:true, expectedAssigned:false})));
      expect(result.counts).toEqual({added:ids.length,removed:0,unchanged:3-ids.length,excluded:1});
      expect(result.items[3].proposed).toBeNull();
    }
    expect(saved.every(p=>p.assigned===false)).toBe(true);
  });
  it("only stages the delta from saved values, preserving separate decisions on removal", () => {
    const current = saved.map(p=>({...p,assigned:true}));
    const preview = moduleAccessPreview("create",current);
    expect(preview.changes).toEqual([{id:3,assigned:false,expectedAssigned:true}]);
    expect(preview.counts).toEqual({added:0,removed:1,unchanged:2,excluded:1});
    expect(moduleAccessPreview("none",current).changes.map(x=>x.id)).toEqual([1,2,3]);
    expect(moduleAccessPreview("full",current).changes).toEqual([]);
  });
  it("maps the reviewed HR update verb separately from creating an employee", () => {
    const hr = [
      row(1,"hr.employees.view","view",{module_code:"HR"}),
      row(2,"hr.employees.update","update",{module_code:"hr"}),
      row(3,"hr.employees.create","create",{module_code:"hr"}),
      row(4,"hr.employees.archive","archive",{module_code:"hr"}),
    ];
    expect(moduleAccessPreview("edit",hr).changes.map(x=>x.id)).toEqual([1,2]);
    expect(moduleAccessPreview("create",hr).changes.map(x=>x.id)).toEqual([1,3]);
    expect(moduleAccessPreview("full",hr).changes.map(x=>x.id)).toEqual([1,2,3]);
  });
  it("does not substitute a weaker preset when the selected action cannot be assigned", () => {
    for (const level of ["create","edit","approve","unknown","constructor",""]) {
      const result=moduleAccessPreview(level,[saved[0], saved[3],row(9,"dms.validation.review","review")]);
      expect(result.changes).toEqual([]);
      expect(result.reason).toBeTruthy();
      expect(result.items.every(item=>item.proposed===null)).toBe(true);
    }
    expect(moduleAccessPreview("create",[saved[1]]).changes).toEqual([]);
  });
  it("rejects duplicate IDs or codes, mixed modules, invalid assignments and malformed levels", () => {
    for (const sample of [
      [...saved, {...saved[1], id: 7}], [...saved,{...saved[0],permission_code:"dms.view"}],
      [...saved, row(6,"hr.view","view",{module_code:"hr"})],
      [...saved, {...saved[2],id:0}], [...saved,{...saved[2],id:1.5}], [],
    ]) {
      expect(moduleAccessPreview("full",sample).changes).toEqual([]);
      expect(moduleAccessPreview("full",sample).reason).toBeTruthy();
    }
  });
  it("preserves locks, inactive, inherited, held, reclassified and mismatched rows both ways", () => {
    for (const patch of [
      {lock:"Protected"}, {lock:""}, {is_active:false}, {inherited:true},
      {administrator_scope:"held"},{administrator_scope:"global"},{administrator_scope:"company"},
      {administrator_scope:null},{action_code:"upload"},{action_code:null},{permission_code:"future.upload"},{source_module_code:"dms_alt"},
    ]) {
      for (const assigned of [true,false]) {
        const preview=moduleAccessPreview(assigned?"none":"full",[saved[0],{...saved[1],assigned,...patch}]);
        expect(preview.items[1].proposed).toBeNull();
        expect(preview.changes.some(c=>c.id===2)).toBe(false);
      }
    }
  });
  it("keeps all registered held, sensitive, destructive, elevated and self/team codes separate", () => {
    const protectedRows = permissions.filter(p=>p.scope!=="branch" ||
      /(^|\.)(self|team|payroll|confidential|medical|banking|finance|approve|archive|delete|share_external|download|admin|export|manage_security|agents|bulk|sensitive_fields)(\.|$)/.test(p.code));
    expect(protectedRows.filter(p=>p.scope==="held")).toHaveLength(86);
    for (const p of protectedRows) {
      for (const action of ["view","create","edit","update"]) {
        const single=row(1,p.code,action,{administrator_scope:p.scope,module_code:p.module,assigned:true});
        expect(moduleAccessPreview("none",[single]).changes).toEqual([]);
      }
    }
  });
});


describe("bulk role protection", () => {
  it("preserves the alternate final settlement gate for every HR access level", () => {
    for (const level of moduleAccessLevels) {
      for (const assigned of [false,true]) {
        const preview = moduleAccessPreview(level.id, [
          row(1, "hr.view", "view", {module_code:"hr"}),
          row(2, "hr.actions.view", "view", {module_code:"hr", assigned}),
        ]);
        expect(preview.items[1].proposed).toBeNull();
        expect(preview.changes.some(c=>c.id===2)).toBe(false);
      }
    }
  });
  it("limits ordinary system role staging to confirmed global administrators", () => {
    for (const role of ["dms_manager","finance_manager","fleet_manager","hr_manager","hse_manager",
      "inventory_manager","operations_manager","procurement_manager","rental_manager","workshop_manager"]) {
      expect(bulkRoleRestriction(role,true)).toBeTruthy();
      expect(bulkRoleRestriction(role,true,false)).toBeTruthy();
      expect(bulkRoleRestriction(role,true,true)).toBeNull();
    }
    expect(bulkRoleRestriction("hr_officer",false)).toBeNull();
    expect(bulkRoleRestriction("unreviewed_system_role",true,true)).toBeTruthy();
  });
  it("preserves reserved administrators, self-service, read-only and privileged test roles", () => {
    expect(bulkRoleRestriction("custom", true)).toBeTruthy();
    for(const role of ["system_admin", "group_admin", "company_admin", "branch_admin", "ai_manager", "test_role", "read_only_user", "employee_self_service"]) {
      expect(bulkRoleRestriction(role,false)).toBeTruthy();
      expect(bulkRoleRestriction(role,false,true)).toBeTruthy();
      expect(bulkRoleRestriction(role,true,true)).toBeTruthy();
    }
  });
  it("protects scoped automation, verifier and payroll role grants even when non-system", () => {
    for(const role of ["algt_dms_sharepoint_pilot", "dms_icadii_saved_eid_verifier", "icad_ii_payroll_recovery",
      "dms_four_pilot_intake", "dms_four_pilot_ai_fill", "dms_four_pilot_catalog", "dms_four_pilot_review", "dms_four_pilot_lifecycle"]) {
      expect(bulkRoleRestriction(role,false)).toBeTruthy();
      expect(bulkRoleRestriction(role,false,true)).toBeTruthy();
      expect(bulkRoleRestriction(role,true,true)).toBeTruthy();
      expect(bulkRoleRestriction(" " + role.toUpperCase(),false)).toBeTruthy();
    }
  });
  it("requires a known role code and explicit non-system status", () => {
    expect(bulkRoleRestriction(" ", false)).toBeTruthy();
    expect(bulkRoleRestriction("custom", undefined as unknown as boolean)).toBeTruthy();
    expect(bulkRoleRestriction("ordinary_team", false)).toBeNull();
  });
});

describe("simplified module presets", () => {
  const catalog = Object.freeze([
    ...saved, row(5,"dms.validation.review","review"), row(6,"dms.entity_matching.review","review"),
    row(7,"dms.expiry.manage","manage"), row(8,"dms.documents.view.hr"),
    row(9,"dms.documents.download","download"), row(10,"dms.documents.manage_security","manage"),
  ]);
  const assigned = (...ids: number[]) => catalog.map(item => ({ ...item, assigned: ids.includes(item.id) }));

  it("recognizes only exact saved levels and preserves custom exceptions", () => {
    expect(modulePresetLevels.map(item => item.label)).toEqual(["None","Viewer","User","Manager","Administrator"]);
    expect(currentModulePreset(catalog)).toBe("None");
    expect(currentModulePreset(assigned(1))).toBe("Viewer");
    expect(currentModulePreset(assigned(1,2,3))).toBe("User");
    expect(currentModulePreset(assigned(1,2,3,5,6))).toBe("Manager");
    expect(currentModulePreset(assigned(1,2,3,7))).toBe("Administrator");
    for (const ids of [[1,2], [2,3], [1,2,3,5], [1,2,3,5,6,7], [8], [1,9], [1,2,3,4], [1,10]]) {
      expect(currentModulePreset(assigned(...ids))).toBe("Custom");
    }
  });

  it("offers exact inspection candidates without automatically staging them, in either direction", () => {
    for (const [level, additions, checks] of [
      ["none",[],[]], ["viewer",[1],[]], ["user",[1,2,3],[]],
      ["manager",[1,2,3],[5,6]], ["admin",[1,2,3],[7]],
    ] as const) {
      const preview = moduleAccessPreview(level,catalog);
      expect(preview.reason).toBeNull();
      expect(preview.changes.map(item => item.id)).toEqual(additions);
      expect(preview.reviewItems.map(item => item.id)).toEqual(checks);
      const granted = moduleAccessPreview(level,assigned(...catalog.map(item => item.id)));
      expect(granted.changes.every(item => item.id <= 3)).toBe(true);
      expect(granted.items.slice(3).every(item => item.proposed === null)).toBe(true);
    }
  });

  it("blocks incomplete and unsupported levels and excludes stale or protected review rights", () => {
    for (const level of ["user","manager","admin"]) {
      const blocked = moduleAccessPreview(level,catalog.filter(item => item.id !== 2));
      expect(blocked.reason).toBeTruthy();
      expect(blocked.changes).toEqual([]);
      if (level !== "user") expect(blocked.reviewItems.length).toBeGreaterThan(0);
    }
    for (const patch of [
      {lock:"Protected"}, {inherited:true}, {is_active:false}, {administrator_scope:"held"},
      {administrator_scope:"global"}, {source_module_code:"dms_alt"}, {action_code:"approve"},
      {permission_code:"dms.future.review"}, {id:1},
    ]) {
      const blocked = moduleAccessPreview("manager",[...saved,{...catalog[4],...patch}]);
      expect(blocked.reason).toBeTruthy();
      expect(blocked.changes).toEqual([]);
      expect(blocked.reviewItems).toEqual([]);
    }
  });
});
