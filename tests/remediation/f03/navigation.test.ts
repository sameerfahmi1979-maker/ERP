import { expect, it } from 'vitest';
import { canAccessRoute, getFirstPermittedRoute } from '@/lib/rbac/route-access-registry';
import { permissionModuleGroup, permissionModuleLabel, permissionScopeLabel } from '@/lib/rbac/permission-taxonomy';

it.each(['hr.employees.view.self','hr.employees.view.team','hr.employee_profile.view'])('has a reachable employee entry for %s', code => {
 expect(canAccessRoute('/admin/hr/employees',[code],false)).toBe(true);
 expect(getFirstPermittedRoute([code],false)).toBe('/admin/hr/employees');
 expect(canAccessRoute('/admin/users',[code],false)).toBe(false);
});
it('does not treat generic HR admin as employee subject authority',()=>{
 expect(canAccessRoute('/admin/hr/employees',['hr.admin'],false)).toBe(false);
});
it.each(['HR','hr_payroll','hr.recruitment','Human Resource','Human Resources'])('groups display taxonomy %s without changing grants',code=>{
 expect(permissionModuleGroup(code)).toBe('hr');
 expect(permissionModuleLabel(code)).toBe('Human Resources');
});
it('keeps other namespaces distinct',()=>{
 expect(permissionModuleGroup('hrish')).toBe('hrish');
 expect(permissionModuleGroup('roles')).toBe('roles');
});
it('labels the company and branch separately without widening the scope',()=>{
 expect(permissionScopeLabel({scope_type:'branch',owner_company_id:101,branch_id:201})).toBe('Company 101 / branch 201');
 expect(permissionScopeLabel({scope_type:'company',owner_company_id:101,branch_id:null})).toBe('Company 101');
 expect(permissionScopeLabel({scope_type:'global',owner_company_id:null,branch_id:null})).toBe('Global');
});
it.each([
  ['/admin/hr/dashboard', ['hr.dashboard.view'], ['hr.admin']],
  ['/admin/hr/time/attendance', ['hr.attendance.view'], ['hr.attendance.manage']],
  ['/admin/hr/time/shifts', ['hr.attendance.view'], ['hr.admin']],
  ['/admin/hr/time/leave', ['hr.leave.view'], ['hr.leave.manage']],
  ['/admin/hr/operations/assignments', ['hr.assignments.view'], ['hr.assignments.manage']],
  ['/admin/hr/operations/readiness', ['hr.assignments.view'], ['hr.admin']],
  ['/admin/hr/operations/blocks', ['hr.assignments.view'], ['hr.admin']],
  ['/admin/hr/actions/pro', ['hr.actions.view'], ['hr.actions.manage']],
  ['/admin/hr/actions/approvals', ['hr.actions.view'], ['hr.actions.manage']],
  ['/admin/hr/actions/disciplinary', ['hr.actions.view', 'hr.confidential.view'], ['hr.actions.view']],
  ['/admin/hr/actions/eos', ['hr.actions.view'], ['hr.eos.manage']],
  ['/admin/hr/recruitment/offers', ['hr.recruitment.manage'], ['hr.admin']],
  ['/admin/hr/operations/workshop-labour', ['hr.workshop.labour.review', 'hr.attendance.view'], ['hr.workshop.labour.review']],
  ['/admin/hr/payroll/workshop', ['hr.payroll.workshop.review', 'hr.payroll.view'], ['hr.payroll.workshop.review']],
  ['/admin/reports/templates', ['reports.view'], ['settings.email.view']],
  ['/dms/notifications', ['dms.notifications.view'], ['dms.documents.view']],
  ['/modules/workshop/job-work', ['workshop.jobs.manage'], ['supply.request']],
])('reflects scoped page entry for %s', (path, granted, insufficient) => {
  expect(canAccessRoute(path, granted, false)).toBe(true);
  expect(canAccessRoute(path, insufficient, false)).toBe(false);
});

it.each([
  ['/admin/notifications/email-queue', 'notifications.admin'],
  ['/admin/notifications/email-queue', 'notifications.email_queue.view'],
  ['/admin/notifications/logs', 'notifications.logs.view'],
  ['/admin/notifications/templates', 'notifications.templates.view'],
  ['/admin/dms/notification-settings', 'dms.notifications.settings.manage'],
  ['/admin/settings/ai', 'settings.ai.usage.view'],
  ['/admin/settings/email', 'settings.email.logs.view'],
  ['/admin/master-data/parties/types', 'master_data.parties.manage_types'],
])('requires %s to use the global grant for %s', (path, code) => {
  expect(canAccessRoute(path, [code], false, [])).toBe(false);
  expect(canAccessRoute(path, [code], false, [code])).toBe(true);
});

it('does not accept global grants intended for other notification functions', () => {
  expect(canAccessRoute('/admin/notifications/logs', ['notifications.manage'], false, ['notifications.manage'])).toBe(false);
  expect(canAccessRoute('/admin/notifications/templates', ['notifications.templates.manage'], false, ['notifications.templates.manage'])).toBe(false);
});

it.each([
  ['/modules/fleet/12', 'fleet.assets.view'],
  ['/modules/fleet/operations/12', 'fleet.operations.view'],
  ['/modules/workshop/job-work/12', 'workshop.jobs.manage'],
])('rechecks the family access predicate for record %s', (path, grant) => {
  expect(canAccessRoute(path, [grant], false)).toBe(true);
  expect(canAccessRoute(path, ['dashboard.view'], false)).toBe(false);
});

it('does not reopen Payroll Finance using generic reports authority alone', () => {
  const path = '/admin/reports/run/fin_payroll_reconciliation';
  expect(canAccessRoute(path, ['reports.view', 'reports.run'], false)).toBe(false);
  expect(canAccessRoute(path, ['reports.view', 'reports.run', 'hr.payroll.finance.reconcile'], false)).toBe(true);
});

it.each([
  ['/admin/ai/dashboard', 'ai.dashboard.view'],
  ['/admin/ai/dashboard', 'ai.dashboard.admin'],
  ['/admin/ai/dashboard', 'ai.common.view'],
  ['/admin/ai/dashboard', 'ai.common.admin'],
  ['/admin/dms/ai-observability', 'dms.ai_observability.view'],
  ['/admin/dms/ai-observability', 'dms.ai_observability.admin'],
  ['/admin/dms/ai-observability', 'dms.admin'],
  ['/admin/dms/ai-observability', 'settings.ai.view'],
  ['/admin/dms/ai-observability', 'settings.ai.manage'],
])('uses only global observability grants for %s (%s)', (path, code) => {
  expect(canAccessRoute(path, [code], false, [])).toBe(false);
  expect(canAccessRoute(path, [code], false, [code])).toBe(true);
  expect(canAccessRoute(path, ['ai.assistant.view'], false, ['ai.assistant.view'])).toBe(false);
  expect(canAccessRoute(path, [], true, [])).toBe(true);
});

it.each([
  ['/admin/roles', 'roles.view'],
  ['/admin/roles/record/42?mode=edit', 'roles.view'],
  ['/admin/roles/record/new', 'roles.manage'],
  ['/admin/permissions/', 'permissions.view'],
  ['/admin/dms/intelligence', 'dms.admin'],
  ['/admin/common-master-data/designations', 'common_md.designations.view'],
  ['/admin/common-master-data/approval-roles/record/42', 'common_md.view'],
  ['/admin/common-master-data/dms-required-documents', 'common_md.dms_required_documents.view'],
  ['/admin/master-data/uom/categories', 'master_data.uom.manage'],
  ['/admin/master-data/finance-basics/banks/record/9', 'master_data.lookups.lock'],
  ['/admin/master-data/finance-basics/currencies/record/new', 'master_data.finance_basics.manage'],
])('keeps a scoped selector grant out of %s while allowing global readers and administrators', (route, code) => {
  expect(canAccessRoute(route, [code], false)).toBe(false);
  expect(canAccessRoute(route, [code], false, [code])).toBe(true);
  expect(canAccessRoute(route, [], true)).toBe(true);
});

it('uses the permitted landing screen for both role catalogues and employee selectors', () => {
  expect(getFirstPermittedRoute(['roles.view'], false)).toBe('/notifications');
  expect(getFirstPermittedRoute(['roles.view'], false, ['roles.view'])).toBe('/admin/roles');
  expect(getFirstPermittedRoute(['common_md.work_sites.view'], false)).toBe('/admin/common-master-data');
  expect(getFirstPermittedRoute(['common_md.designations.view'], false)).toBe('/notifications');
  expect(getFirstPermittedRoute([], true)).toBe('/dashboard');
});

it.each([
  ['/admin/hr/time', ['hr.leave.view'], ['hr.leave.manage']],
  ['/admin/hr/search', ['hr.compliance.view'], ['hr.admin']],
  ['/admin/hr/settings/training-types', ['hr.settings.view'], ['hr.employees.view']],
  ['/admin/hr/recruitment/candidates/record/new', ['hr.recruitment.manage'], ['hr.recruitment.view']],
  ['/admin/hr/payroll/runs', ['hr.payroll.run.policy'], ['hr.payroll.run.manage']],
  ['/admin/hr/payroll/runs', ['hr.payroll.run.manage', 'hr.payroll.view'], ['hr.payroll.view']],
  ['/admin/hr/payroll/approvals', ['hr.payroll.run.approve', 'hr.payroll.view'], ['hr.payroll.run.approve']],
  ['/admin/hr/payroll/settlement', ['hr.payroll.wps.issue', 'hr.payroll.view'], ['hr.payroll.wps.issue']],
  ['/admin/hr/payroll/payslips', ['hr.payroll.payslip.view', 'hr.payroll.view'], ['hr.payroll.payslip.view']],
  ['/admin/global-approvals', ['hr.actions.view', 'hr.actions.manage'], ['hr.actions.view']],
  ['/admin/global-approvals', ['hr.leave.view', 'hr.leave.manage'], ['hr.leave.manage']],
  ['/admin/global-approvals', ['dms.approvals.history.view'], ['hr.attendance.manage']],
  ['/admin/master-data', ['master_data.dashboard.view'], ['master_data.geography.view']],
  ['/admin/master-data/geography/areas', ['master_data.geography.view'], ['master_data.geography.manage']],
  ['/admin/master-data/uom/categories/record/12', ['master_data.uom.view'], ['master_data.uom.manage']],
  ['/admin/common-master-data', ['common_md.departments.view'], ['common_md.manage']],
  ['/admin/dms/metadata-definitions', ['dms.documents.view'], ['dms.documents.upload']],
  ['/admin/dms/retention-policies', ['dms.documents.view'], ['dms.documents.upload']],
  ['/dms/renewals', ['dms.renewals.view'], ['dms.documents.view']],
  ['/dms/documents/record/new', ['dms.documents.view', 'dms.documents.upload'], ['dms.documents.view']],
  ['/admin/reports/templates/governance', ['reports.manage'], ['reports.template.approve']],
  ['/assistant', ['ai.assistant.admin'], ['ai.common.admin']],
])('uses the complete page requirements for %s', (path, granted, insufficient) => {
  expect(canAccessRoute(path, granted, false)).toBe(true);
  expect(canAccessRoute(path, insufficient, false)).toBe(false);
  expect(canAccessRoute(path, [], true)).toBe(true);
});

it('keeps creation separate from reading and requires all three global party grants', () => {
  const route = '/admin/master-data/parties/record/new';
  const codes = ['master_data.party_master.view', 'master_data.parties.create', 'numbering.rules.generate'];
  expect(canAccessRoute(route, codes, false, codes)).toBe(true);
  for (const missing of codes) {
    expect(canAccessRoute(route, codes, false, codes.filter(code => code !== missing))).toBe(false);
  }
});

it.each(['hr.payroll.view', 'hr.payroll.view.self', 'hr.payroll.view.team'])('allows %s to read salaries and requires banking for WPS', payroll => {
  expect(canAccessRoute('/admin/hr/payroll', [payroll], false)).toBe(true);
  expect(canAccessRoute('/admin/hr/payroll/salaries', [payroll], false)).toBe(true);
  expect(canAccessRoute('/admin/hr/payroll/wps', [payroll], false)).toBe(false);
  for (const bank of ['hr.banking.view', 'hr.banking.view.self', 'hr.banking.view.team']) {
    expect(canAccessRoute('/admin/hr/payroll/wps', [payroll, bank], false)).toBe(true);
    expect(canAccessRoute('/admin/hr/payroll/wps', [bank, 'hr.admin', 'hr.payroll.manage'], false)).toBe(false);
  }
});

it('requires global registry visibility and run authority for analytical report screens', () => {
  const path = '/admin/reports/run/HR_WPS_READINESS';
  expect(canAccessRoute(path, ['reports.run'], false)).toBe(false);
  expect(canAccessRoute(path, ['reports.view'], false, ['reports.view'])).toBe(false);
  expect(canAccessRoute(path, ['reports.view', 'reports.run'], false)).toBe(false);
  expect(canAccessRoute(path, ['reports.view', 'reports.run'], false, ['reports.view'])).toBe(false);
  expect(canAccessRoute(path, ['reports.view', 'reports.run', 'hr.payroll.view', 'hr.banking.view'], false, ['reports.view'])).toBe(true);
  expect(canAccessRoute(path, [], true)).toBe(true);
});
