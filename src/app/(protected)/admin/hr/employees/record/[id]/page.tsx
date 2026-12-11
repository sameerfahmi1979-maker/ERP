import { redirect, notFound } from "next/navigation";
import { readEmployeeDossier } from "@/server/reads/employees";
import { LoadError } from "@/components/erp/load-error";
import { EmployeeWorkspaceForm } from "@/features/hr/employees/employee-workspace-form";
import Link from "next/link";
import { EmployeeMessageLink } from "@/features/messages/entry-points";
import {NotificationArrival} from '@/features/notifications/notification-open';
import {readNotificationTaskContext} from '@/server/notification-task-context';
import {employeeRecordSection} from '@/lib/hr/employee-navigation';

export const dynamic = "force-dynamic";
export const revalidate = 0;

interface EmployeeRecordPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ mode?: string; f10_open?:string;task?:string;task_id?:string;section?:string|string[];tab?:string|string[] }>;
}

export default async function EmployeeRecordPage({
  params,
  searchParams,
}: EmployeeRecordPageProps) {
  const { id: idStr } = await params;
  const { mode: modeParam,f10_open,task,task_id,section,tab } = await searchParams;

  const id = Number(idStr);
  if (!Number.isSafeInteger(id) || id <= 0) {
    notFound();
  }

  const recordPath = `/admin/hr/employees/record/${id}`;
  const initialSection = employeeRecordSection(section ?? tab);
  const retryQuery = new URLSearchParams();
  if (modeParam === "edit" || modeParam === "view") retryQuery.set("mode", modeParam);
  if (initialSection) retryQuery.set(section === undefined ? "tab" : "section", initialSection);
  if (typeof f10_open === "string") retryQuery.set("f10_open", f10_open);
  if (typeof task === "string") retryQuery.set("task", task);
  if (typeof task_id === "string") retryQuery.set("task_id", task_id);
  const retryHref = retryQuery.size ? `${recordPath}?${retryQuery}` : recordPath;

  const result = await readEmployeeDossier(id);
  if (result.status === "access-denied") redirect("/access-denied");
  if (result.status === "retryable") return <LoadError title="Employee record" retryHref={retryHref} />;
  if (result.status !== "available") {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-4 text-muted-foreground">
        <h2 className="text-lg font-medium">Employee unavailable</h2>
        <p className="text-sm">
          This record may be unavailable or you may no longer have permission to view it.
        </p>
        <Link href="/admin/hr/employees" className="text-sm underline text-primary">
          Back to All Employees
        </Link>
      </div>
    );
  }

  const taskContext = task === undefined ? null : await readNotificationTaskContext(recordPath, task, task_id, f10_open);
  const mode = modeParam === "edit" && result.canEdit ? "edit" : "view";

  return (
    <div className="h-full">
      <EmployeeMessageLink employeeId={String(id)} />
      {task===undefined?<NotificationArrival token={f10_open} path={recordPath}/>:!taskContext&&<p role="alert">The notified task is unavailable, changed or no longer permitted. Its alert has not been marked read.</p>}
      <EmployeeWorkspaceForm
        employee={result.employee}
        initialSection={initialSection}
        mode={mode}
        authContext={result.authContext}
        notificationTask={taskContext??undefined}
      />
    </div>
  );
}
