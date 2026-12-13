# ERP DMS — AI-First Upload-to-Fill Workflow Standard

**Document:** `docs/standards/ERP_DMS_AI_FIRST_UPLOAD_TO_FILL_WORKFLOW_STANDARD.md`  
**Status:** APPROVED STANDARD (DMS.10A)  
**Applies to:** Interactive DMS intake and the separate Release 3 scheduled filing path

**Interactive baseline:** 1.0 — 2026-06-15

**Scheduled filing amendment:** Release 3 candidate — 2026-12-13

---

## 1. Core Principle

### Interactive confirmation

Interactive AI suggestions require explicit confirmation. Queue visibility, a
worker switch, an administrator role and an extraction score do not grant
filing authority. The interactive path may never impersonate a service.

> In the ALGT ERP DMS, the primary document creation path is **Upload-First, AI-Fills, User-Reviews, then Save**. Manual data entry before upload is the fallback path, not the default.

### Release 3 scheduled filing

Only an authenticated Global System Administrator with a valid ERP session
and an active global `system_admin` assignment may grant or revoke standing
authorization. One administrator grants it once for a specific DMS service
and registered source. The grant remains in force until revoked, independent
of the administrator's subsequent session or assignment. It requires no
second approver, periodic reauthorization or per-file AI Quality approval.
Workers cannot grant themselves authority or act as administrators.

Grant Intake, AI Fill, Review and Lifecycle separately for the registered HR
source. Each service may perform only its assigned stage. Only Review may
file a document. Its default grant allows `file` alone. Duplicate linking
remains outside this grant. HR access confers no finance, legal or executive
access.

Use the authenticated administrator operations for each company and branch.

| Operation | Required scope and result |
|---|---|
| `dms_list_standing_worker_policies` | Inspect the policies for the actual company and branch before changing authority. |
| `dms_grant_standing_worker_policy` | Match the registered source, root and exclusions by binding digest. Supply the stage, worker ID, machine profile and Auth user. Only Review requires an eligible filing notice officer. Pass null for other stages. Retain the returned revision. |
| `dms_revoke_standing_worker_policy` | Revoke the exact revision in that company and branch. Confirm the result before issuing a replacement. |

**Optional document renewal.** Only for Review, the administrator may set
the tenth argument of `dms_grant_standing_worker_policy`, `p_allow_renewal`,
to `true`. It defaults to `false`. The service must also hold both
`dms.renewals.manage` and `dms.documents.edit` in the exact company and
branch. Changing this option requires a new grant revision.

Verify the predecessor and replacement before completing a renewal. All
native F07 checks still apply, including document access, matching scope,
type and subject, replacement eligibility, required approvals, expiry and
`dms.expiry.manage` where applicable. Two missing employee links cannot
establish a match. Hold any unresolved case for review.

Record each grant and revocation with its administrator, scope, revision
and time. To change the scope, revoke the old revision and issue a new one.
Use the candidate's current `priorRevision` as `p_prior_revision` when
granting authority. The first grant uses zero. A request from before a
revocation cannot reissue the grant. Keep previous revisions and filing
receipts for audit.

### Preparing dedicated service roles

Before the first ALGT BR1 rollout, enroll the four service identities and
verify the registered HR source. Pause all four queues and drain active
leases. Only the database operator may run the private provisioning step
`erp_private.dms_provision_registered_worker_permissions`. It adds missing
HR document access to the existing dedicated Intake, AI Fill and Lifecycle
roles. The optional second argument enables provisioning of the two Review
renewal permissions. It defaults to false.

Check the returned count and retain the rollout ID with the release record.
Each added permission has a private receipt tied to the exact role, assignment
and service identity. Remove the affected permission before repurposing a
role. Provisioning neither grants standing authority nor changes schedules.

### Runtime checks

Each service uses its own short-lived credentials. Refresh them separately
from the grant. Invalid credentials stop execution. Refreshing credentials
cannot restore a revoked grant or expand its scope.

At the native filing commit, recheck the pinned grant revision, service
identity, current permissions, source binding, company, branch,
confidentiality, pause state, lease and operation ID. Require verified
source and evidence revisions, duplicate and renewal checks and an eligible
notice recipient. Resolve uncertain commits by their original operation ID.
Never infer ownership from a missing employee link.

This exception covers scheduled DMS archival actions only. Approval rules
for leave, payroll and other business transactions remain unchanged. Release
acceptance still requires evidence, replay and authority tests. This standard
does not activate a worker or grant access.

---

## 2. The AI-First Intake Flow

Every interactive AI-assisted file upload MUST follow this sequence:

```
1. User uploads file (dropzone / scan)
2. File stored in dms-temp bucket via signed URL
3. Draft document auto-created (status = "pending_ai_review")
   - title  = original filename (no extension, sanitized)
   - type   = null (AI will suggest)
   - category = null (AI will suggest)
4. File moved to dms-documents bucket; dms_document_files created
5. runDmsAiAnalysisForDocument() called automatically
6. User redirected to AI Review screen
7. AI-filled form shown with confidence badges
8. User reviews, corrects wrong or missing fields
9. User clicks "Approve & Save"
10. applyAiResultToDocument() writes all accepted values
11. status → "active" (or "pending_review" if approval workflow enabled)
12. Expiry reminders generated
13. Audit event: "document_ai_reviewed_and_approved"
```

---

## 3. Document Status Values

| Status | Meaning | Who sets it |
|---|---|---|
| `draft` | Created manually, no AI involved | User via manual form |
| `pending_ai_review` | Created from upload, awaiting AI review | System (AI-first intake) |
| `pending_review` | Awaiting human approval (separate approvals workflow) | System or user |
| `approved` | Approved via approvals workflow | Approver |
| `active` | Finalized, active document | User (approve & save) or system |
| `rejected` | Rejected | Approver |
| `expired` | Expired by expiry date | System |
| `archived` | Manually archived | User |
| `superseded` | Replaced by newer version | System |

Documents in `pending_ai_review` that are older than 7 days with no files attached may be cleaned up by a scheduled job (planned, DMS.12+).

---

## 4. AI Review Screen Requirements

The AI Review screen MUST:

1. Show AI-suggested values as **pre-filled editable controls** — not as static text in a separate tab.
2. Show a **confidence badge** next to every AI-filled field.
3. Allow the user to **edit any field** directly in the review form.
4. Have a prominent **"Approve & Save"** footer action.
5. Have a **"Re-run AI"** button if results are poor.
6. Have a **"Save Draft"** button to preserve the current state without finalizing.
7. Have a **"Discard"** option (cancels AI intake, marks document as abandoned).
8. **Never auto-save** any AI suggestion without explicit user action.
9. Required fields (title, document type, category) MUST be validated before approval is allowed.

Confidence badge display:
- `high` (≥ 0.80) — shown prominently, no warning
- `medium` (0.50–0.79) — shown with a review cue
- `low` (< 0.50) — shown with a clear warning; field highlighted for manual review
- `needs_manual_review` — AI explicitly flagged this field; must not be auto-accepted

---

## 5. Manual Creation Path (Fallback)

The manual creation path (existing `DmsCreateDocumentFromUploadDialog` or the New Document form) MUST remain available as a fallback. It should NOT be the default for file-based document creation.

Use manual path when:
- User knows the document type and wants to enter fields directly
- AI is not configured or has no active provider
- Document is a pure metadata record with no file attachment

---

## 6. Prohibited Patterns

The following MUST NEVER occur in interactive intake. The audit and API key
restrictions also apply to scheduled workers.

```
❌ AI auto-saves document type, category, title, or metadata without user confirmation.
❌ AI changes dms_documents fields without user-triggered applyAiResultToDocument().
❌ User is forced to fill title + type before AI runs.
❌ AI results are only visible in a separate tab (not in the creation/review form).
❌ OCR text, AI prompts, or raw AI responses are logged in audit events.
❌ API keys are returned to the client.
❌ dms_document_metadata_values is populated before AI review approval.
```

---

## 7. Server Action Contracts

### `createDraftDocumentFromUpload(uploadSessionId)`

- Input: `upload_session_id`
- Creates `dms_documents` with `status = "pending_ai_review"`, minimal title
- Copies file from dms-temp → dms-documents
- Sets `dms_upload_sessions.document_id = newDocId`
- Returns: `{ documentId, documentNo }`

### `runDmsAiAnalysisForDocument(documentId)` (existing — DMS.10)

- Already handles PDF text extraction + image vision in one call
- Can be called immediately after draft creation
- Stores results in `dms_ai_extraction_jobs` + `dms_ai_extraction_results`

### `applyAiResultToDocument(documentId, aiResultId, accepted, metadataValues)`

- Input: accepted field values (after user review)
- Updates `dms_documents` with confirmed type, category, title, dates
- Inserts `dms_document_metadata_values` for accepted metadata fields
- Updates `dms_ai_extraction_results.ai_status = "accepted"`
- Sets `dms_documents.status = "active"` (or `"pending_review"`)
- Generates expiry reminders if expiry_date is set
- Writes audit event: `"document_ai_reviewed_and_approved"`

---

## 8. UX Copy Standards

| Action | Button label |
|---|---|
| Trigger AI intake from inbox | "Upload & AI Fill" |
| Approve in review screen | "Approve & Save" |
| Save without finalizing | "Save Draft" |
| Re-run AI analysis | "Re-run AI" |
| Discard AI intake | "Discard" |
| Open manual creation | "Create Manually" |

Do NOT use:
- "Run OCR" as a user-visible primary action (OCR is internal to AI pipeline)
- "Submit" or generic labels
- "AI Submit" (confusing)

---

## 9. Related Standards and Rules

| Document | Path |
|---|---|
| Administrator scope | [ERP administrator scope standard](ERP_ADMINISTRATOR_SCOPE_STANDARD.md) |
| DMS standard | `.cursor/rules/erp-dms-standard.mdc` |
| AI-first upload rule | `.cursor/rules/erp-dms-ai-first-upload-standard.mdc` |
| AI settings standard | `.cursor/rules/erp-ai-settings-standard.mdc` |
| Workspace form standard | `docs/standards/ERP_GLOBAL_WORKSPACE_UNSAVED_FORM_DRAFT_STANDARD.md` |
| DMS.10 report | `implementation_Review/ERP_DMS_10_AI_DOCUMENT_CLASSIFICATION_AND_EXTRACTION_PROVIDER_ABSTRACTION_IMPLEMENTATION_REPORT.md` |
| DMS.10A report | `implementation_Review/ERP_DMS_10A_AI_FIRST_UPLOAD_TO_FILL_WORKFLOW_INVESTIGATION_AND_REDESIGN_REPORT.md` |
