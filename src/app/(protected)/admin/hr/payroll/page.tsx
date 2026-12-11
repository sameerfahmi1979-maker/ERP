import { redirect } from "next/navigation";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { canReadPayrollInquiry } from "@/lib/reads/hr-payroll-inquiries-schema";
import { Clock, DollarSign, FileText, Landmark, PauseCircle } from "lucide-react";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import Link from "next/link";
import { HrReportsMenu } from "@/components/erp/hr-reports-menu";
import { availableHrReports } from "@/server/report-screen-access";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const PAYROLL_SECTIONS = [
  {
    href: "/admin/hr/payroll/salaries",
    icon: DollarSign,
    title: "Salary Profiles",
    description: "View employee payroll profiles, gross salaries, and payroll group assignments.",
    kind: "salary",
  },
  {
    href: "/admin/hr/payroll/wps",
    icon: Landmark,
    title: "WPS Readiness",
    description: "Monitor WPS readiness, missing data, and payroll holds for employees in your scope.",
    kind: "wps",
  },
] as const;

export default async function HrPayrollHubPage() {
  const authContext = await getAuthContext();

  const canView = canReadPayrollInquiry(authContext, "salary");
  const canSetPolicy = hasPermission(authContext, "hr.payroll.run.policy") &&
    authContext.permissionCodes.includes("hr.payroll.run.policy");
  const canCalculate = authContext.permissionCodes.includes("hr.payroll.run.manage") &&
    authContext.permissionCodes.includes("hr.payroll.view");
  if (!canView && !canSetPolicy) {
    redirect("/access-denied");
  }

  return (
    <div className="container mx-auto py-6 space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Payroll &amp; WPS</h1>
          <p className="text-muted-foreground mt-1">
            Manage payroll readiness, salary profiles, WPS enrollment, and payroll holds.
          </p>
        </div>
        {canReadPayrollInquiry(authContext, "wps") && hasPermission(authContext, "hr.payroll.view") &&
          hasPermission(authContext, "reports.run") &&
          <HrReportsMenu reports={availableHrReports(authContext, [{ reportCode: "HR_WPS_READINESS", label: "WPS Readiness" }])} />}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {authContext.permissionCodes.includes("hr.payroll.view") &&
          (authContext.permissionCodes.includes("hr.payroll.run.submit") || authContext.permissionCodes.includes("hr.payroll.run.approve")) &&
          <Link href="/admin/hr/payroll/approvals">
            <Card className="h-full transition-colors hover:bg-accent/50">
              <CardHeader>
                <div className="flex items-center gap-2"><DollarSign className="h-5 w-5 text-primary" /><CardTitle>Payroll approvals</CardTitle></div>
                <CardDescription>Submit or decide an exact monthly payroll version.</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {authContext.permissionCodes.includes("hr.payroll.view") &&
          (authContext.permissionCodes.includes("hr.payroll.wps.issue") || authContext.permissionCodes.includes("hr.payroll.payment.reconcile")) &&
          <Link href="/admin/hr/payroll/settlement">
            <Card className="h-full transition-colors hover:bg-accent/50">
              <CardHeader>
                <div className="flex items-center gap-2"><Landmark className="h-5 w-5 text-primary" /><CardTitle>WPS &amp; payments</CardTitle></div>
                <CardDescription>Prepare approved salary files and reconcile employee payments.</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {authContext.permissionCodes.includes("hr.payroll.view") && authContext.permissionCodes.includes("hr.payroll.payslip.view") &&
          <Link href="/admin/hr/payroll/payslips">
            <Card className="h-full transition-colors hover:bg-accent/50">
              <CardHeader>
                <div className="flex items-center gap-2"><FileText className="h-5 w-5 text-primary" /><CardTitle>Payslips</CardTitle></div>
                <CardDescription>Issue and retrieve original payslips for reconciled payroll.</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {(canCalculate || canSetPolicy) &&
          <Link href="/admin/hr/payroll/runs">
            <Card className="h-full transition-colors hover:bg-accent/50">
              <CardHeader>
                <div className="flex items-center gap-2"><DollarSign className="h-5 w-5 text-primary" /><CardTitle>Payroll runs</CardTitle></div>
                <CardDescription>{canCalculate ? "Calculate monthly drafts and review each employee’s pay lines." : "Review monthly payroll rules for your assigned branches."}</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {authContext.permissionCodes.includes("hr.payroll.workshop.review") && authContext.permissionCodes.includes("hr.payroll.view") &&
          <Link href="/admin/hr/payroll/workshop">
            <Card className="h-full transition-colors hover:bg-accent/50">
              <CardHeader>
                <div className="flex items-center gap-2"><DollarSign className="h-5 w-5 text-primary" /><CardTitle>Workshop overtime</CardTitle></div>
                <CardDescription>Review eligible time and linked corrections by payroll cutoff.</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {authContext.roleAssignments?.some(a=>a.ownerCompanyId&&a.permissionCodes.includes("hr.payroll.trip_allowance.review"))&&
          <Link href="/admin/hr/payroll/trip-allowances">
            <Card className="h-full hover:border-primary/50">
              <CardHeader>
                <div className="flex items-center gap-2"><DollarSign className="h-5 w-5 text-primary" /><CardTitle>Trip allowances</CardTitle></div>
                <CardDescription>Review loaded legs, delivery proof and linked adjustments.</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {authContext.roleAssignments?.some(a => a.ownerCompanyId && a.permissionCodes.includes("hr.payroll.fleet_time.review")) &&
          <Link href="/admin/hr/payroll/fleet-time">
            <Card className="h-full hover:border-primary/50">
              <CardHeader>
                <div className="flex items-center gap-2"><Clock className="h-5 w-5 text-primary" /><CardTitle>Fleet overtime</CardTitle></div>
                <CardDescription>Review verified Fleet work and its original pay basis.</CardDescription>
              </CardHeader>
            </Card>
          </Link>}
        {PAYROLL_SECTIONS.map((section) => {
          if (!canReadPayrollInquiry(authContext, section.kind)) return null;
          const Icon = section.icon;
          return (
            <Link key={section.href} href={section.href}>
              <Card className="hover:border-primary/50 transition-colors cursor-pointer h-full">
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <Icon className="h-5 w-5 text-primary" />
                    <CardTitle className="text-base">{section.title}</CardTitle>
                  </div>
                  <CardDescription>{section.description}</CardDescription>
                </CardHeader>
              </Card>
            </Link>
          );
        })}

        {/* Payroll holds â€” note */}
        {canView && <Card className="border-dashed">
          <CardHeader>
            <div className="flex items-center gap-2">
              <PauseCircle className="h-5 w-5 text-muted-foreground" />
              <CardTitle className="text-base text-muted-foreground">Payroll Holds</CardTitle>
            </div>
            <CardDescription>
              Place or release payroll holds from the individual Employee Profile â†’ Payroll &amp; WPS tab.
            </CardDescription>
          </CardHeader>
        </Card>}
      </div>
    </div>
  );
}

