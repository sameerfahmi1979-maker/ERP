/**
 * ERP USERS.4 â€” Route Access Registry
 *
 * Maps sidebar-visible route paths to their required permission(s).
 * This is a UX-only registry used for:
 *   1. Permission-aware sidebar item filtering (AppSidebar)
 *   2. First-permitted-route calculation (post-login redirect)
 *
 * SECURITY NOTE: This file does NOT provide security enforcement.
 * Every protected page still independently calls hasPermission() / requirePermission().
 * Even if a user bypasses sidebar filtering via direct URL, the server-side page guard blocks them.
 *
 * Rules:
 * - requiredPermission: user must have exactly this permission code
 * - requiredAnyPermissions: user must have at least one of these codes
 * - requiredAllPermissions: user must have all listed codes
 * - requiredAnyGlobalPermissions: user must have at least one code from a Global System assignment
 * - requiredAllGlobalPermissions: all listed codes must come from Global System assignments
 * - anyOf: at least one complete alternative must match, in addition to the other requirements
 * - requiresGlobalAdmin: only system_admin or group_admin can see/access
 * - publicToAllActive: any active authenticated user (no specific permission needed)
 * - If none set and item is not disabled: visible to all (safe fallback for unregistered routes)
 */

import { canUseApplication, isGlobalAdmin } from "./scope";
import { assignmentScopeError } from "./administrator-policy";
import { workQueuePermissions } from "@/lib/operations/work-queue-contract";
import type { AuthContext } from "./check";
import { getOperationalAccessPath } from "@/lib/workspace/operational-workspace-routes";
import { reportRunWorkspacePattern } from "@/lib/workspace/workspace-additional-routes";
import { PAYROLL_FINANCE_REPORT } from "@/lib/report-center/payroll-finance-contract";
import { aiDailyDashboardViewPermissions, dmsAiObservabilityViewPermissions } from "@/lib/ai/observability/access";

export type RouteAccess = {
  requiredPermission?: string;
  requiredAnyPermissions?: string[];
  requiredAllPermissions?: string[];
  requiredAnyGlobalPermissions?: readonly string[];
  requiredAllGlobalPermissions?: readonly string[];
  anyOf?: readonly RouteAccess[];
  requiresGlobalAdmin?: boolean;
  publicToAllActive?: boolean;
};

const employeeListPermissions = ["hr.employees.view", "hr.employee_profile.view", "hr.employees.view.self", "hr.employees.view.team"];

const payrollViewPermissions = ["hr.payroll.view", "hr.payroll.view.self", "hr.payroll.view.team"];
const bankingViewPermissions = ["hr.banking.view", "hr.banking.view.self", "hr.banking.view.team"];
const dmsApprovalPermissions = ["dms.approvals.view", "dms.approvals.act", "dms.approvals.admin", "dms.approvals.history.view", "dms.documents.approve", "dms.admin"];

const financeReferenceAccess: RouteAccess = {
  anyOf: [
    { requiredPermission: "master_data.finance_basics.view" },
    { requiredAnyGlobalPermissions: ["master_data.finance_basics.manage", "master_data.lookups.lock"] },
  ],
};
const uomAccess: RouteAccess = {
  anyOf: [
    { requiredPermission: "master_data.uom.view" },
    { requiredAnyGlobalPermissions: ["master_data.uom.manage"] },
  ],
};

const payrollFinanceAccess: RouteAccess = { requiredAllPermissions: ["reports.view", "reports.run", "hr.payroll.finance.reconcile"] };

export const ROUTE_ACCESS_REGISTRY: Record<string, RouteAccess> = {
  // â”€â”€ Overview â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  "/dashboard":                                   { requiredPermission: "dashboard.view" },
  "/notifications":                               { publicToAllActive: true },
  "/messages":                                    { publicToAllActive: true },
  "/ai-agent-center":                             { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/modules/inventory":                          { requiredAnyPermissions: ["supply.setup", "supply.stock", "supply.approve", "supply.request", "supply.value"] },
  "/modules/procurement":                        { requiredAnyPermissions: ["supply.purchase", "supply.purchase.approve"] },
  "/modules/fleet/fuel":                         { requiredAnyPermissions: ["supply.fuel", "supply.approve"] },
  "/modules/workshop/job-work":                  { requiredAnyPermissions: ["workshop.labour.record", "workshop.labour.approve", "workshop.labour.cost", "workshop.jobs.manage", "workshop.jobs.release", "workshop.outside.manage", "workshop.finance.intake", "supply.purchase.approve"] },
  "/modules/workshop":                           { requiredAnyPermissions: ["fleet.inspections.report", "workshop.assess", "workshop.jobs.manage", "workshop.jobs.release", "fleet.maintenance.manage"] },
  "/modules/fleet":                              { requiredPermission: "fleet.assets.view" },
  "/admin/operations/work-queues":              { requiredAnyPermissions: [...workQueuePermissions] },
  "/modules/fleet/operations":                   { requiredPermission: "fleet.operations.view" },
  "/modules/fleet/time":                         { requiredAnyPermissions: ["fleet.operations.view", "fleet.time.enter", "fleet.time.verify", "fleet.time.host"] },
  "/modules/fleet/fines":                        { requiredAnyPermissions: ["fleet.fines.view", "fleet.fines.record", "fleet.fines.match", "fleet.fines.verify", "fleet.incidents.manage", "workshop.recoveries.intake"] },
  "/modules/fleet/allowances":                   { requiredAnyPermissions: ["fleet.operations.view", "fleet.allowance.submit", "fleet.allowance.approve", "hr.payroll.trip_allowance.review"] },
  "/modules/fleet/allowance-rates":               { requiredAnyPermissions: ["fleet.allowance.rates.prepare", "fleet.allowance.rates.approve"] },

  // â”€â”€ Human Resource â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  "/admin/hr/dashboard":                          { requiredAnyPermissions: ["hr.dashboard.view", "hr.employees.view"] },
  "/admin/hr/search":                             {
    requiredAnyPermissions: [
      "hr.employees.view", "hr.recruitment.view", "hr.compliance.view", "hr.attendance.view",
      "hr.leave.view", "hr.payroll.view", "hr.assignments.view", "hr.actions.view",
    ],
  },
  "/admin/hr/document-browser":                   { requiredPermission: "hr.employees.view", requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/hr/employees":                          { requiredAnyPermissions: employeeListPermissions },
  "/admin/hr/employees/record/new":               { requiredPermission: "hr.employees.create", requiredAnyPermissions: employeeListPermissions },
  "/admin/hr/actions":                            { requiredPermission: "hr.actions.view" },
  "/admin/hr/actions/pro":                        { requiredPermission: "hr.actions.view" },
  "/admin/hr/actions/disciplinary":               { requiredAllPermissions: ["hr.actions.view", "hr.confidential.view"] },
  "/admin/hr/actions/approvals":                  { requiredPermission: "hr.actions.view" },
  "/admin/hr/actions/final-settlement":           { requiredPermission: "hr.exit.settlement.view" },
  "/admin/hr/actions/eos":                        { requiredAnyPermissions: ["hr.actions.view", "hr.eos.view"] },
  "/admin/hr/time":                               { requiredAnyPermissions: ["hr.attendance.view", "hr.leave.view"] },
  "/admin/hr/time/attendance":                    { requiredPermission: "hr.attendance.view" },
  "/admin/hr/time/leave":                         { requiredPermission: "hr.leave.view" },
  "/admin/hr/time/shifts":                        { requiredPermission: "hr.attendance.view" },
  "/admin/hr/recruitment":                        { requiredAnyPermissions: ["hr.recruitment.view", "hr.recruitment.manage"] },
  "/admin/hr/recruitment/candidates/record/new":  { requiredPermission: "hr.recruitment.manage" },
  "/admin/hr/recruitment/requisitions":           { requiredAnyPermissions: ["hr.recruitment.view", "hr.recruitment.manage"] },
  "/admin/hr/recruitment/candidates":             { requiredAnyPermissions: ["hr.recruitment.view", "hr.recruitment.manage"] },
  "/admin/hr/recruitment/interviews":             { requiredAnyPermissions: ["hr.recruitment.view", "hr.recruitment.manage"] },
  "/admin/hr/recruitment/offers":                 { requiredAnyPermissions: ["hr.recruitment.view", "hr.recruitment.manage"] },
  "/admin/hr/recruitment/onboarding":             { requiredAnyPermissions: ["hr.recruitment.view", "hr.recruitment.manage"] },
  "/admin/hr/payroll":                            { requiredAnyPermissions: [...payrollViewPermissions, "hr.payroll.run.policy"] },
  "/admin/hr/payroll/salaries":                   { requiredAnyPermissions: payrollViewPermissions },
  "/admin/hr/payroll/wps":                        {
    anyOf: payrollViewPermissions.map(requiredPermission => ({ requiredPermission, requiredAnyPermissions: bankingViewPermissions })),
  },
  "/admin/hr/payroll/runs":                       {
    anyOf: [
      { requiredPermission: "hr.payroll.run.policy" },
      { requiredAllPermissions: ["hr.payroll.run.manage", "hr.payroll.view"] },
    ],
  },
  "/admin/hr/payroll/approvals":                  { requiredPermission: "hr.payroll.view", requiredAnyPermissions: ["hr.payroll.run.submit", "hr.payroll.run.approve"] },
  "/admin/hr/payroll/settlement":                  { requiredPermission: "hr.payroll.view", requiredAnyPermissions: ["hr.payroll.wps.issue", "hr.payroll.payment.reconcile"] },
  "/admin/hr/payroll/payslips":                    { requiredAllPermissions: ["hr.payroll.view", "hr.payroll.payslip.view"] },
  "/admin/hr/payroll/workshop":                   { requiredAllPermissions: ["hr.payroll.workshop.review", "hr.payroll.view"] },
  "/admin/hr/payroll/fleet-time":                 { requiredPermission: "hr.payroll.fleet_time.review" },
  "/admin/hr/payroll/trip-allowances":            { requiredPermission: "hr.payroll.trip_allowance.review" },
  "/admin/hr/operations/workshop-labour":         { requiredAllPermissions: ["hr.workshop.labour.review", "hr.attendance.view"] },
  "/admin/hr/operations/workshop-referrals":     { requiredPermission: "hr.workshop.referrals.view" },
  "/admin/hr/operations/recoveries":             { requiredAnyPermissions: ["hr.recovery.review", "hr.recovery.policy", "hr.recovery.accounts"] },
  "/admin/hr/operations":                         { requiredPermission: "hr.assignments.view" },
  "/admin/hr/operations/assignments":             { requiredPermission: "hr.assignments.view" },
  "/admin/hr/operations/readiness":               { requiredPermission: "hr.assignments.view" },
  "/admin/hr/operations/blocks":                  { requiredPermission: "hr.assignments.view" },
  "/admin/hr/settings":                           { requiredAnyPermissions: ["hr.settings.view", "hr.settings.manage", "hr.admin"] },

  // â”€â”€ Documents (DMS) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  "/dms":                                         { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/dms/documents":                               { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/dms/documents/record/new": {
    anyOf: [
      { requiredPermission: "dms.admin" },
      { requiredAllPermissions: ["dms.documents.view", "dms.documents.upload"] },
    ],
  },
  "/dms/approvals":                               { requiredAnyPermissions: dmsApprovalPermissions },
  "/dms/inbox":                                   { requiredAnyPermissions: ["dms.documents.upload", "dms.documents.view", "dms.admin"] },
  "/dms/inbox/batches":                           { requiredAnyPermissions: ["dms.documents.upload", "dms.documents.view", "dms.admin"] },
  "/dms/archive":                                 { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/dms/review-queue":                            { requiredAnyPermissions: ["dms.review_queue.view", "dms.review_queue.manage", "dms.documents.review_ai", "dms.admin"] },
  "/dms/expiring":                                { requiredAnyPermissions: ["dms.expiry.view", "dms.documents.view", "dms.admin"] },
  "/dms/renewals":                                { requiredAnyPermissions: ["dms.renewals.view", "dms.renewals.manage", "dms.admin"] },
  "/dms/notifications":                           { requiredAnyPermissions: ["dms.notifications.view", "dms.notifications.manage", "dms.admin"] },
  "/admin/dms":                                   { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/browser":                           { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/notification-settings":            { requiredAnyGlobalPermissions: ["dms.admin", "dms.notifications.manage", "dms.notifications.settings.manage"] },
  "/admin/dms/approval-workflows":               { requiredAnyPermissions: ["dms.approvals.admin", "dms.admin"] },
  "/admin/dms/categories":                        { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/document-types":                    { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/metadata-definitions":              { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/tags":                              { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/retention-policies":                { requiredAnyPermissions: ["dms.documents.view", "dms.admin"] },
  "/admin/dms/intelligence":                      { requiredAnyGlobalPermissions: ["dms.admin"] },
  "/admin/dms/ai-observability":                  { requiredAnyGlobalPermissions: dmsAiObservabilityViewPermissions },

  // â”€â”€ Reports â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  "/admin/reports": {
    anyOf: [
      { requiredPermission: "reports.view", requiredAnyGlobalPermissions: ["reports.view"] },
      payrollFinanceAccess,
      { requiredPermission: "reports.manage" },
    ],
  },
  "/dev/auth-debug":                              { requiresGlobalAdmin: true },
  "/admin/reports/templates":                     { requiredAnyPermissions: ["reports.view", "reports.manage"] },
  "/admin/reports/public-links":                  { requiredAnyPermissions: ["reports.view", "reports.publish", "reports.verify.admin", "reports.manage"] },
  "/admin/reports/templates/governance":          { requiredAnyPermissions: ["reports.view", "reports.manage"] },
  "/admin/reports/history":                       { requiredAnyPermissions: ["reports.view", "reports.history.view"] },
  "/admin/reports/schedules":                     { requiredAnyPermissions: ["reports.schedule.view", "reports.schedule.manage"] },
  "/admin/reports/template-studio":               { requiredAnyPermissions: ["reports.manage"] },
  "/admin/reports/output-ops":                    { requiredAnyPermissions: ["outputs.ops.view"] },

  // â”€â”€ Master Data â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  "/admin/common-master-data":                    {
    anyOf: [
      { requiredAnyPermissions: ["common_md.view", "common_md.departments.view", "common_md.work_sites.view", "common_md.work_calendars.view"] },
      { requiredAnyGlobalPermissions: ["common_md.view", "common_md.designations.view", "common_md.approval_roles.view", "common_md.dms_required_documents.view"] },
    ],
  },
  "/admin/common-master-data/departments/record/new": { requiredAnyPermissions: ["common_md.manage", "common_md.departments.manage"] },
  "/admin/common-master-data/work-sites/record/new": { requiredAnyPermissions: ["common_md.manage", "common_md.work_sites.manage"] },
  "/admin/common-master-data/work-calendars/record/new": { requiredAnyPermissions: ["common_md.manage", "common_md.work_calendars.manage"] },
  "/admin/common-master-data/designations/record/new": { requiredAnyGlobalPermissions: ["common_md.manage", "common_md.designations.manage"] },
  "/admin/common-master-data/approval-roles/record/new": { requiredAnyGlobalPermissions: ["common_md.manage", "common_md.approval_roles.manage"] },
  "/admin/common-master-data/dms-required-documents/record/new": { requiredAnyGlobalPermissions: ["common_md.manage", "common_md.dms_required_documents.manage"] },
  "/admin/common-master-data/departments":        { requiredAnyPermissions: ["common_md.view", "common_md.departments.view"] },
  "/admin/common-master-data/designations":       { requiredAnyGlobalPermissions: ["common_md.view", "common_md.designations.view"] },
  "/admin/common-master-data/work-sites":         { requiredAnyPermissions: ["common_md.view", "common_md.work_sites.view"] },
  "/admin/common-master-data/work-calendars":     { requiredAnyPermissions: ["common_md.view", "common_md.work_calendars.view"] },
  "/admin/common-master-data/approval-roles":     { requiredAnyGlobalPermissions: ["common_md.view", "common_md.approval_roles.view"] },
  "/admin/common-master-data/dms-required-documents": { requiredAnyGlobalPermissions: ["common_md.view", "common_md.dms_required_documents.view"] },
  "/admin/master-data/geography/countries":       { requiredPermission: "master_data.geography.view" },
  "/admin/master-data/geography/emirates":        { requiredPermission: "master_data.geography.view" },
  "/admin/master-data/geography/cities":          { requiredPermission: "master_data.geography.view" },
  "/admin/master-data/geography/areas":           { requiredPermission: "master_data.geography.view" },
  "/admin/master-data/geography/ports":           { requiredPermission: "master_data.geography.view" },
  "/admin/master-data/parties/record/new": {
    requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"],
    requiredAllGlobalPermissions: ["master_data.parties.create", "numbering.rules.generate"],
  },
  "/admin/master-data/parties/banks":             financeReferenceAccess,
  "/admin/master-data/parties":                   { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/customers":         { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/vendors":           { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/subcontractors":    { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/consultants":       { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/recruitment-agencies": { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/government-authorities": { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/insurance-companies": { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/license-issuers":   { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.party_master.view"] },
  "/admin/master-data/parties/types":             { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.parties.manage_types"] },
  "/admin/master-data/parties/service-categories": { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.parties.manage_services"] },
  "/admin/master-data/parties/relationship-types": { requiredAnyGlobalPermissions: ["master_data.parties.view", "master_data.parties.manage_relationships"] },
  "/admin/master-data/finance-basics/currencies": financeReferenceAccess,
  "/admin/master-data/finance-basics/payment-terms": financeReferenceAccess,
  "/admin/master-data/finance-basics/tax-types":  financeReferenceAccess,
  "/admin/master-data/finance-basics/banks":      financeReferenceAccess,
  "/admin/master-data/finance-basics/cost-centers": financeReferenceAccess,
  "/admin/master-data/finance-basics/profit-centers": financeReferenceAccess,
  "/admin/master-data/uom/categories":            uomAccess,
  "/admin/master-data/uom/units":                 uomAccess,
  "/admin/master-data/uom/conversions":           uomAccess,

  // â”€â”€ Administration â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  "/admin/global-approvals": {
    anyOf: [
      { requiredPermission: "users.view", requiredAnyPermissions: ["users.roles.assign", "users.update"] },
      { requiredAnyPermissions: dmsApprovalPermissions },
      { requiredAllPermissions: ["hr.actions.view", "hr.actions.manage"] },
      { requiredAllPermissions: ["hr.leave.view", "hr.leave.manage"] },
      { requiredAllPermissions: ["hr.attendance.view", "hr.attendance.manage"] },
      { requiredAllPermissions: ["fleet.operations.view", "fleet.operations.approve"] },
      { requiredPermission: "fleet.assets.view", requiredAnyPermissions: ["fleet.custody.approve", "integrated.custody.transfer"] },
      { requiredAnyPermissions: ["fleet.allowance.approve", "workshop.jobs.release", "hr.recovery.review", "hr.recovery.accounts", "hr.payroll.run.approve", "hr.exit.settlement.approve"] },
    ],
  },
  "/admin/users/record/new":                      { requiredPermission: "users.create" },
  "/admin/organizations/record/new":              { requiredAnyGlobalPermissions: ["organizations.manage"] },
  "/admin/branches/record/new":                   { requiredPermission: "branches.manage" },
  "/admin/settings/numbering/record/new":         { requiredAnyGlobalPermissions: ["numbering.rules.manage"] },
  "/admin/users":                                 { requiredPermission: "users.view" },
  "/admin/organizations":                         { requiredPermission: "organizations.view" },
  "/admin/branches":                              { requiredPermission: "branches.view" },
  "/admin/roles":                                 { requiredAnyGlobalPermissions: ["roles.view"] },
  "/admin/roles/record/new":                       { requiredAnyGlobalPermissions: ["roles.manage"] },
  "/admin/permissions":                           { requiredAnyGlobalPermissions: ["permissions.view"] },
  "/admin/settings/numbering":                    { requiredAnyGlobalPermissions: ["numbering.rules.view", "numbering.rules.manage", "numbering.rules.lock"] },
  "/admin/settings/email":                        { requiredAnyGlobalPermissions: ["settings.email.view", "settings.email.manage", "settings.email.test", "settings.email.secrets.manage", "settings.email.feature_flags.manage", "settings.email.logs.view"] },
  "/admin/settings/branding":                     { requiredAnyGlobalPermissions: ["branding.app.view", "branding.app.manage", "reports.manage"] },
  "/admin/notifications":                         { requiredAnyGlobalPermissions: ["notifications.manage", "notifications.admin"] },
  "/admin/notifications/email-queue":             { requiredAnyGlobalPermissions: ["notifications.email_queue.view", "notifications.email_queue.manage", "notifications.admin"] },
  "/admin/notifications/templates":               { requiredAnyGlobalPermissions: ["notifications.templates.view", "notifications.admin"] },
  "/admin/notifications/logs":                    { requiredAnyGlobalPermissions: ["notifications.logs.view", "notifications.admin"] },
  "/admin/master-data":                           { requiredPermission: "master_data.dashboard.view" },
  "/admin/master-data/lookups/categories":        { requiredAnyGlobalPermissions: ["master_data.lookups.view", "master_data.lookups.manage", "master_data.lookups.lock"] },
  "/admin/master-data/lookups/values":            { requiredAnyGlobalPermissions: ["master_data.lookups.view", "master_data.lookups.manage", "master_data.lookups.lock"] },
  "/admin/master-data/lookups/system":            { requiredAnyGlobalPermissions: ["master_data.lookups.view", "master_data.lookups.manage", "master_data.lookups.lock"] },
  "/admin/audit":                                 { requiredPermission: "audit.view" },
  "/admin/settings/ai":                           { requiredAnyGlobalPermissions: ["settings.ai.view", "settings.ai.manage", "settings.ai.test", "settings.ai.secrets.manage", "settings.ai.usage.view"] },
  "/admin/ai/dashboard":                          { requiredAnyGlobalPermissions: aiDailyDashboardViewPermissions },
  "/admin/ai/audit-explainer":                    { requiredAnyGlobalPermissions: ["ai.audit_explainer.view", "ai.audit_explainer.use", "ai.audit_explainer.admin", "ai.common.view", "ai.common.admin"] },
  "/admin/ai/data-quality":                       { requiredAnyGlobalPermissions: ["ai.data_quality.view", "ai.common.view", "ai.common.admin"] },
  "/admin/ai/duplicates":                         { requiredAnyGlobalPermissions: ["ai.duplicates.view", "ai.common.admin"] },
  "/admin/ai/compliance":                         { requiredAnyGlobalPermissions: ["ai.compliance.view", "ai.common.admin"] },
  "/admin/ai/risk":                               { requiredAnyGlobalPermissions: ["ai.risk.view", "ai.common.admin"] },
  "/search":                                      { requiredAnyPermissions: ["ai.search.use", "ai.search.view", "ai.common.admin"] },
  "/assistant":                                   { requiredAnyPermissions: ["ai.assistant.use", "ai.assistant.view", "ai.assistant.admin"] },
};

const reportRunAccess: RouteAccess = { requiredAllPermissions: ["reports.view", "reports.run"], requiredAnyGlobalPermissions: ["reports.view"] };

// Mirror the fixed sensitive checks in canOpenReport. The live report entry
// and the caller's exact subject scope are still verified by the runner.
const sensitiveReportRules: Record<string, RouteAccess> = {
  HR_WPS_READINESS: { requiredPermission: "hr.payroll.view", requiredAnyPermissions: bankingViewPermissions },
  HR_DISCIPLINARY_SUMMARY: ROUTE_ACCESS_REGISTRY["/admin/hr/actions/disciplinary"],
  ADMIN_PERMISSION_MATRIX: { requiredAnyGlobalPermissions: ["permissions.view", "roles.view"] },
};

function findRouteAccess(pathname: string): RouteAccess | undefined {
  const exact = ROUTE_ACCESS_REGISTRY[pathname];
  if (exact) return exact;

  // Entity-specific employee and DMS records retain their subject-aware server checks.
  const record = /^(\/admin\/(?:roles|users|branches|organizations|settings\/numbering|hr\/recruitment\/candidates|(?:common-master-data|master-data)\/.+))\/record\/\d+$/.exec(pathname);
  if (record && ROUTE_ACCESS_REGISTRY[record[1]]) return ROUTE_ACCESS_REGISTRY[record[1]];
  if (/^\/admin\/hr\/settings\/[^/]+$/.test(pathname)) return ROUTE_ACCESS_REGISTRY["/admin/hr/settings"];
  if (/^\/dms\/inbox\/batch\/[^/]+$/.test(pathname)) return ROUTE_ACCESS_REGISTRY["/dms/inbox/batches"];
  if (/^\/admin\/master-data\/customers(?:\/record\/(?:new|\d+))?$/.test(pathname)) return ROUTE_ACCESS_REGISTRY["/admin/master-data/parties/customers"];
  const create = /^\/admin\/master-data\/(geography|finance-basics|lookups|uom)\/[^/]+\/record\/new$/.exec(pathname);
  if (create) {
    if (create[1] === "geography") return { requiredPermission: "master_data.geography.view", requiredAnyGlobalPermissions: ["master_data.geography.manage"] };
    const family = create[1] === "finance-basics" ? "finance_basics" : create[1];
    return { requiredAnyGlobalPermissions: ["master_data." + family + ".manage"] };
  }

  const operationalPath = getOperationalAccessPath(pathname);
  if (operationalPath) return ROUTE_ACCESS_REGISTRY[operationalPath];

  return undefined;
}

/** Navigation admission only. Page and data guards still resolve the exact record and assigned scope. */
export function canAccessRoute(
  path: string,
  permissionCodes: string[],
  isGlobalAdmin: boolean,
  globalPermissionCodes: string[] = [],
  approvalInboxAllowed?: boolean,
  restrictedRoutes: readonly string[] = [],
): boolean {
  const pathname = path.split(/[?#]/)[0].replace(/\/+$/, "");
  // The union of sidebar permission codes can combine unrelated Fleet assignments.
  if (pathname === "/admin/global-approvals" && approvalInboxAllowed === false) return false;
  if (isGlobalAdmin) return true;
  const report = reportRunWorkspacePattern.exec(pathname)?.[1].toUpperCase();
  if (report && report !== PAYROLL_FINANCE_REPORT && !matchesAccess(reportRunAccess, permissionCodes, globalPermissionCodes)) return false;
  const key = report ? "/admin/reports/run/" + report : pathname;
  const access = report ? reportRules[report] : findRouteAccess(pathname);
  return !restrictedRoutes.includes(key) && (!access || !!access.publicToAllActive || matchesAccess(access, permissionCodes, globalPermissionCodes));
}

function matchesAccess(access: RouteAccess, permissionCodes: string[], globalPermissionCodes: string[]): boolean {
  if (access.requiresGlobalAdmin) return false;
  if (access.anyOf && !access.anyOf.some(rule => matchesAccess(rule, permissionCodes, globalPermissionCodes))) return false;
  return (!access.requiredPermission || permissionCodes.includes(access.requiredPermission))
    && (!access.requiredAllPermissions || access.requiredAllPermissions.every(code => permissionCodes.includes(code)))
    && (!access.requiredAnyPermissions || access.requiredAnyPermissions.some(code => permissionCodes.includes(code)))
    && (!access.requiredAllGlobalPermissions || access.requiredAllGlobalPermissions.every(code => globalPermissionCodes.includes(code)))
    && (!access.requiredAnyGlobalPermissions || access.requiredAnyGlobalPermissions.some(code => globalPermissionCodes.includes(code)));
}

// Project only denials into the shell. No assignment IDs or company/branch
// relationships need to be serialized for navigation or workspace restoration.
const reportRules: Record<string, RouteAccess> = {
  ...sensitiveReportRules,
  [PAYROLL_FINANCE_REPORT]: payrollFinanceAccess,
};
function needsCombinedGrant(rule: RouteAccess): boolean {
  return !!(rule.requiredAllPermissions?.length || rule.requiredAllGlobalPermissions?.length ||
    (rule.requiredPermission && rule.requiredAnyPermissions) || rule.anyOf?.some(needsCombinedGrant));
}

const combinedRoutes = Object.entries({
  ...ROUTE_ACCESS_REGISTRY,
  ...Object.fromEntries(Object.entries(reportRules).map(([code, rule]) => ["/admin/reports/run/" + code, rule])),
})
  .filter(([, rule]) => needsCombinedGrant(rule));

function hasCompleteAssignment(ctx: AuthContext, rule: RouteAccess): boolean {
  return !!ctx.roleAssignments?.some(a =>
    Number.isSafeInteger(a.roleId) && a.roleId > 0 && a.roleCode?.trim() &&
    !assignmentScopeError(a.roleCode, a.ownerCompanyId, a.branchId) &&
    matchesAccess(rule, a.permissionCodes, a.ownerCompanyId === null ? a.permissionCodes : []));
}

export function getNavigationRestrictions(ctx: AuthContext): string[] {
  if (isGlobalAdmin(ctx)) return [];
  return combinedRoutes.filter(([, rule]) =>
    matchesAccess(rule, ctx.permissionCodes, ctx.globalPermissionCodes ?? []) &&
    !hasCompleteAssignment(ctx, rule)
  ).map(([path]) => path);
}

export function canOpenHrDocumentBrowser(ctx: AuthContext): boolean {
  const path = "/admin/hr/document-browser";
  return canUseApplication(ctx) && (isGlobalAdmin(ctx) ||
    (canAccessRoute(path, ctx.permissionCodes, false) && hasCompleteAssignment(ctx, ROUTE_ACCESS_REGISTRY[path])));
}

/** Priority-ordered list of routes to try for post-login redirect */
const FIRST_ROUTE_PRIORITY = [
  "/dashboard",
  "/admin/hr/dashboard",
  "/admin/hr/employees",
  "/dms",
  "/admin/reports",
  "/admin/users",
  "/admin/roles",
  "/admin/roles/record/new",
  "/admin/master-data/parties",
  "/admin/common-master-data",
  "/notifications",
];

/**
 * Returns the first route the user is permitted to access,
 * or "/no-access" if none match.
 */
export function getFirstPermittedRoute(
  permissionCodes: string[],
  isGlobalAdmin: boolean,
  globalPermissionCodes: string[] = [],
  restrictedRoutes: readonly string[] = [],
): string {
  for (const route of FIRST_ROUTE_PRIORITY) {
    if (canAccessRoute(route, permissionCodes, isGlobalAdmin, globalPermissionCodes, undefined, restrictedRoutes)) return route;
  }
  return "/no-access";
}
