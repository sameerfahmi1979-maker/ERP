import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAuthContextForProfileId } from "@/lib/rbac/check";
import { getEmployeeAccess } from "@/lib/rbac/employee-access";
import { hasPermissionInScope } from "@/lib/rbac/scope";
import {requireDmsNoticeAccess,DMS_NOTICE,confirmedDeliveryMailbox} from './dms-policy';
import { dmsEmailDocumentLabel, dmsEmailEvent, isContextualDmsEmail, renderDmsEmail } from "./dms-notice";
import {notificationDocumentSubjectsAllowed} from '@/server/notification-document-authority';
import {boundedQuery} from './runtime-limits';
import { DeliveryPolicyError, requireQueuePermission } from "./policy";
import { exactQueueTest, QUEUE_TEST } from "../test-message";
import type { EmailClaim } from "./worker";
import type { EmailMessageInput } from "../providers/types";
export interface DeliveryClaim extends EmailClaim {
    created_by: number | null;
    source_module: string;
    source_entity_type: string | null;
    source_entity_id: number | null;
    notification_id: number | null;
    provider_config_id: number | null;
    report_schedule_run_id: number | null;
    source_revision: string | null;
    to_emails: string[];
    cc_emails: string[] | null;
    bcc_emails: string[] | null;
    template_code?: string | null;
    subject: string;
    html_body: string | null;
    text_body: string | null;
    reply_to_email: string | null;
}
/** Queue rows retain stable intent and recipients. Details come from the live event. */
async function prepareDmsNotice(q: DeliveryClaim): Promise<EmailMessageInput> {
    const db = createAdminClient();
    const settings = await db.from("dms_notification_settings").select("is_enabled,email_enabled").eq("id", 1).maybeSingle();
    if (settings.error)
        throw new Error("DMS delivery settings lookup failed");
    if (!settings.data?.is_enabled || !settings.data?.email_enabled)
        throw new DeliveryPolicyError();
    if (!q.notification_id || q.cc_emails?.length || q.bcc_emails?.length || q.to_emails.length !== 1)
        throw new DeliveryPolicyError();
    const { data: n, error } = await db.from("erp_notifications")
        .select("id,source_module,source_entity_type,source_entity_id,notification_type,recipient_user_id")
        .eq("id", q.notification_id).is("deleted_at", null).maybeSingle();
    if (error)
        throw new Error("Notification lookup failed");
    if (!n || n.source_module !== "DMS" || n.source_entity_type !== "dms_documents"
        || !n.recipient_user_id || !n.source_entity_id
        || !((q.source_entity_type === "dms_documents" && q.source_entity_id === n.source_entity_id)
            || (q.source_entity_type === "dms_notification" && q.source_entity_id === n.id)))
        throw new DeliveryPolicyError();
    const recipient = await getAuthContextForProfileId(n.recipient_user_id);
    const { data: doc, error: docError } = await db.from("dms_documents")
        .select("id,owning_company_id,owning_branch_id,confidentiality_level,status,is_archived,expiry_tracking_override,updated_at").eq("id", n.source_entity_id)
        .is("deleted_at", null).maybeSingle();
    if (docError)
        throw new Error("Source lookup failed");
    if(!doc||doc.is_archived||['archived','superseded','deleted'].includes(doc.status))throw new DeliveryPolicyError();
    requireDmsNoticeAccess(recipient,doc);
    if(!await notificationDocumentSubjectsAllowed(recipient,doc.id))throw new DeliveryPolicyError();
    if (!recipient.profile?.auth_user_id) throw new DeliveryPolicyError();
    // Independently check the current confirmed auth mailbox; never use metadata as authorization.
    const { data: auth, error: authError } = await db.auth.admin.getUserById(recipient.profile.auth_user_id);
    if (authError)
        throw new Error("Recipient lookup failed");
    const email = confirmedDeliveryMailbox(auth.user);
    if (!email || email.toLowerCase() !== q.to_emails[0].toLowerCase())
        throw new DeliveryPolicyError();
    if (q.created_by !== null) {
        const sender = await getAuthContextForProfileId(q.created_by);
        requireQueuePermission(sender, "manage");
        requireQueuePermission(sender, "process");
    }
    if (n.notification_type === "approval_withdrawn") throw new DeliveryPolicyError();
    if (!isContextualDmsEmail(n.notification_type)) {
        if (doc.expiry_tracking_override === "ignored") throw new DeliveryPolicyError();
        const eligibility = await boundedQuery(db.rpc("f10_dms_notification_delivery_eligible", { notification_id: n.id }));
        if (eligibility.error) throw Error("Current reminder eligibility unavailable");
        if (eligibility.data !== true) throw new DeliveryPolicyError();
        return { to: [email], ...DMS_NOTICE };
    }

    if (!hasPermissionInScope(recipient, "notifications.view", doc.owning_company_id, doc.owning_branch_id))
        throw new DeliveryPolicyError();
    const current = await boundedQuery(db.rpc("dms_contextual_email_event", { p_notification: n.id }));
    if (current.error) throw Error("Current DMS email event unavailable");
    const event = dmsEmailEvent.safeParse(current.data);
    if (!event.success || event.data.documentId !== doc.id || event.data.recipientId !== n.recipient_user_id ||
        Date.parse(event.data.documentUpdatedAt ?? "") !== Date.parse(doc.updated_at ?? ""))
        throw new DeliveryPolicyError();
    const employeeId = event.data.employeeId;
    let employee: { name: string; code: string } | undefined;
    if (employeeId && dmsEmailDocumentLabel(event.data.typeCode)) {
        const access = await getEmployeeAccess(recipient, employeeId).catch((error: unknown) => {
            if (error instanceof Error && error.message === "Employee unavailable or access denied") return null;
            throw error;
        });
        if (access?.allows("hr.compliance.view") && access.subject.owner_company_id === doc.owning_company_id
            && (doc.owning_branch_id === null || access.subject.branch_id === doc.owning_branch_id)) {
            const subject = await boundedQuery(db.from("employees").select("full_name_en,employee_code")
                .eq("id", employeeId).eq("owner_company_id", doc.owning_company_id).is("deleted_at", null).maybeSingle());
            if (subject.error) throw Error("Current DMS employee reference unavailable");
            const row = subject.data;
            if (row?.full_name_en?.trim() && /^EMP-[0-9]{1,12}$/.test(row.employee_code ?? "")) {
                employee = { name: row.full_name_en.trim().replace(/[\r\n\t]+/g, " ").slice(0, 160), code: row.employee_code };
            }
        }
    }
    return { to: [email], ...renderDmsEmail(event.data, n.id, employee) };
}
export async function prepareQueueMessage(q: DeliveryClaim, signal: AbortSignal): Promise<EmailMessageInput> {
    signal.throwIfAborted();
    if (q.report_schedule_run_id) {
        if (q.source_module !== "REPORTS" || q.source_entity_type !== "erp_report_schedules")
            throw new DeliveryPolicyError();
        const { prepareScheduleMessage } = await import("@/lib/report-center/schedule-execution");
        return prepareScheduleMessage(q, signal);
    }
    if (q.source_module === "HR_PAYSLIP") {
        const { preparePayslipEmail } = await import("@/lib/hr/payroll/payslip-delivery");
        return preparePayslipEmail(q, signal);
    }
    if (q.source_module === "REPORTS")
        throw new DeliveryPolicyError(); // no legacy attachment bypass
    if (q.source_module === "DMS")
        return prepareDmsNotice(q);
    if (!q.created_by || q.source_entity_id || q.notification_id)
        throw new DeliveryPolicyError();
    const actor = await getAuthContextForProfileId(q.created_by);
    requireQueuePermission(actor, "manage");
    requireQueuePermission(actor, "process");
    // A generic queue row carries no reviewed business source. Only the
    // built-in diagnostic to the operator’s current confirmed mailbox is valid.
    if (!actor.profile?.auth_user_id || q.source_module !== "SYSTEM") throw new DeliveryPolicyError();
    const mailbox = await createAdminClient().auth.admin.getUserById(actor.profile.auth_user_id);
    if (mailbox.error) throw Error("Test mailbox lookup failed");
    const email = confirmedDeliveryMailbox(mailbox.data.user);
    if (!email || !exactQueueTest(q, email)) throw new DeliveryPolicyError();
    return {to: [email], subject: QUEUE_TEST.subject, htmlBody: QUEUE_TEST.html_body, textBody: QUEUE_TEST.text_body};
}
