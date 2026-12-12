import { describe, expect, it } from "vitest";
import { permissions } from "../../../docs/security/administrator-capabilities.json";
import { permissionPresets, previewPermissionPreset } from "../../../src/lib/rbac/permission-preset-preview";
import { permissionModuleGroup } from "../../../src/lib/rbac/permission-taxonomy";

type Row = Parameters<typeof previewPermissionPreset>[1][number];
const rows: Row[] = permissions.map((p, i) => ({
  id: i + 1, permission_code: p.code, permission_name: p.code, module_code: permissionModuleGroup(p.module),
  administrator_scope: p.scope, is_active: true, assigned: false, inherited: false, lock: null,
}));
const get = (code: string) => rows.find(row => row.permission_code === code)!;

describe("display-only permission presets", () => {
  it("uses the five levels and never silently rounds up a custom subset", () => {
    expect(permissionPresets.map(p => p.label)).toEqual(["None", "Viewer", "User", "Manager", "Administrator"]);
    const fixture = Object.freeze([Object.freeze({ ...get("dms.documents.upload"), assigned: true }),
      Object.freeze(get("dms.view")), Object.freeze(get("dms.documents.edit"))]);
    expect(previewPermissionPreset("viewer", fixture).counts).toEqual({added:1, removed:1, unchanged:1, excluded:0});
    expect(previewPermissionPreset("user", fixture).counts).toEqual({added:2, removed:0, unchanged:1, excluded:0});
    expect(previewPermissionPreset("none", fixture).counts).toEqual({added:0, removed:1, unchanged:2, excluded:0});
    expect(fixture.map(row => row.assigned)).toEqual([true,false,false]);
  });
  it("separates business review from configuration and always protects final approval", () => {
    const fixture = [get("dms.validation.review"), get("dms.expiry.manage"), get("dms.documents.approve")];
    expect(previewPermissionPreset("manager",fixture).items.map(x=>x.status))
      .toEqual(["Would add","Keep unassigned","Separate decision"]);
    expect(previewPermissionPreset("admin",fixture).items.map(x=>x.status))
      .toEqual(["Keep unassigned","Would add","Separate decision"]);
  });
  it("compares every registered module without suggesting held or broader grants", () => {
    expect(rows.filter(r => r.administrator_scope === "held")).toHaveLength(86);
    for (const moduleName of new Set(rows.map(r=>r.module_code))) {
      const group = rows.filter(r=>r.module_code === moduleName);
      for (const preset of permissionPresets) {
        const { counts, items } = previewPermissionPreset(preset.id,group);
        expect(Object.values(counts).reduce((a,b)=>a+b,0)).toBe(group.length);
        expect(items.some((v,i)=>group[i].administrator_scope !== "branch" && v.status.startsWith("Would"))).toBe(false);
      }
    }
  });
  it("preserves sensitive, self, team, export, destructive and unknown operations under every preset", () => {
    for (const code of ["hr.medical.view","hr.banking.manage","hr.payroll.view","hr.confidential.view",
      "hr.employees.view.team","hr.leave.view.self","dms.documents.view.hr","dms.documents.share_external",
      "dms.documents.download","dms.documents.archive","master_data.finance_basics.export","dms.documents.delete"]) {
      const saved = get(code);
      expect(saved).toBeDefined();
      for (const preset of permissionPresets) {
        for (const assigned of [true,false]) {
          expect(previewPermissionPreset(preset.id,[{...saved,assigned}]).counts.excluded).toBe(1);
        }
      }
    }
    expect(previewPermissionPreset("viewer",[{...get("hr.view"),permission_code:"hr.future.view"}]).counts.excluded).toBe(1);
  });
  it("fails closed for malformed, ambiguous, inactive, locked and inherited rows", () => {
    const row = get("hr.view");
    for (const group of [[row, get("dms.view")], [row,row], [row,{...row,id:900}],
      [{...row,module_code:"fleet"}], [{...row,administrator_scope:null}], [{...row,is_active:false}],
      [{...row,lock:"Current role"}], [{...row,inherited:true}]]) {
      expect(previewPermissionPreset("admin",group).counts.excluded).toBe(group.length);
    }
    expect(previewPermissionPreset("unknown",[{...row,assigned:true}]).counts.excluded).toBe(1);
  });
});
