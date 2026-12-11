/** Only these non-business diagnostics may use a test route. */
export const PROVIDER_TEST = {
  subject: "ALGT ERP Email Test",
  message: "This is a test email from ALGT ERP Email Settings.",
} as const;

export const QUEUE_TEST = {
  subject: "ALGT ERP Test Email",
  html_body: "<p>This is a test email from <strong>ALGT ERP</strong>.</p>",
  text_body: "This is a test email from ALGT ERP.",
  template_code: "SYSTEM_TEST_EMAIL",
} as const;

export function exactQueueTest(q: {
  source_module: string;
  source_entity_id?: number | null;
  source_entity_type?: string | null;
  notification_id?: number | null;
  to_emails: string[];
  cc_emails?: string[] | null;
  bcc_emails?: string[] | null;
  reply_to_email?: string | null;
  subject: string;
  text_body?: string | null;
  html_body?: string | null;
  template_code?: string | null;
}, email: string | null) {
  return !!email && q.source_module === "SYSTEM" && !q.source_entity_id && !q.source_entity_type &&
    !q.notification_id && q.to_emails.length === 1 && q.to_emails[0] === email &&
    !q.cc_emails?.length && !q.bcc_emails?.length && !q.reply_to_email &&
    q.template_code === QUEUE_TEST.template_code && q.subject === QUEUE_TEST.subject &&
    q.text_body === QUEUE_TEST.text_body && q.html_body === QUEUE_TEST.html_body;
}
