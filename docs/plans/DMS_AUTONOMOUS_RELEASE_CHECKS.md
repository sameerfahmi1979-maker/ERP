# DMS scheduled service filing — release checks

**State** | Candidate only. No filing policy is installed or activated by this change.

This is the engineering supplement to the controlled DMS Automation Master Plan. Preserve the restricted plan and execution record outside this repository. Record the live project, principals, evidence links, operations, deployment artifacts, source versions, comparison outcomes and receipts in the restricted release record. Keep employee details, raw documents, storage addresses, credentials and policy payloads out of CI and pull requests.

## Release sequence

1. Identify the production revision of each of the four workers, gateway and ERP. Recover the exact deployed source and image manifests. Compare them with the candidate. In particular, reconcile the two-sided physical evidence reader, scoped provider, reviewer receipt and cohort predicates before replacing any worker. The new Review prompt uses `dms-intake-review/3`. An earlier receipt retains its original version. Never relabel it. The two updated extraction prompts also require matching approvals.
2. Retain the last compatible images and deployment settings. Disable scheduled filing on both sides, fence older consumers, drain active leases and read back uncertain AI dispatches and reserved document numbers before any rollout. Leave unrelated services untouched. The disabled default is intentional.
3. Run [the read-only preflight](../../supabase/tests/dms-four-service-preflight.sql) using a trusted migration connection. Match the isolated and production database fingerprints, grants, migration history and native approval dependencies. Recover any migration missing from the repository using the authorized source of record. Require zero incompatible signatures and zero unresolved commitments before cutover. The fingerprint alone cannot establish schema parity.
4. Rehearse both files, in this order, on a private isolated database matching the current production schema and migration history. Record the starting revisions, backup/restore or forward-recovery test and resulting checksums. Apply the identical reviewed files only after confirming target, rollback artifacts and compatibility with the running services.

| Migration | SHA-256 of the UTF-8 SQL |
|---|---|
| [20261210083500_dms_lifecycle_exact_match_scope.sql](../../supabase/migrations/20261210083500_dms_lifecycle_exact_match_scope.sql) | `9d029dc2a175a7babe1a3b7b9f5d66c769c2f7d00c1f78aba9b2a7ed4532ac66` |
| [20261210090000_dms_scheduled_service_filing.sql](../../supabase/migrations/20261210090000_dms_scheduled_service_filing.sql) | `ceee6be1657588dd538c187ec437d89451e65a7e1312cabad898f7d3945f65eb` |

5. Build and test the exact candidate and merge revision, preserving the required Engineering checks. Confirm leadership of the work queue before allowing Git-driven automatic deployments. Deploy compatible database, gateway and workers in that order. Leave the flag off during rollout. Verify the service identity, source root, authorized company, branch, current credentials, storage limits and build of each consumer.
6. Require an approved dataset, current positive and negative evaluation cases, active profile, matching provider revisions, notification recipient, and verified exact originals. The first adapter is restricted to the supported unlinked Emirates ID scope. A missing employee link never overrides ambiguous company, original, type, duplicate or renewal evidence. Other document families remain outside this adapter until their own evidence checks pass.
7. An authenticated, authorized release owner can issue or revoke a policy through `public.dms_four_manage_service_policy`. Use a stable operation UUID per change. Issuance takes a null revocation target and a complete `dms-service/1` policy matching the migration. Revocation takes the exact policy revision and a null policy. A replay must preserve its original arguments and actor. The Review identity may never issue its own authority. Freeze the source, scope, profile, evaluation, actors, expiry and authority mode. An `evaluated_original` decision covers only its exact result and review. A `qualified_cohort` needs separately validated reusable evidence and eligibility under the native cohort rules.
8. Enable `DMS_FOUR_SERVICE_FILING=enabled` on the verified ERP and scheduled Review service only for the admitted release. Confirm explicitly how unlinked cases outside the policy will be held. No worker can turn itself on. Confirm independent On/Off, pause and schedule controls for each stage, actual receipt timestamps, branch visibility and the displayed worker state. Run now does not authorize automatic filing.

## Verification and recovery

- Run `bash scripts/ci/dms-four-native.sh` on a disposable Linux runner with Docker. The isolated suites cover match scope, fenced queues, independent review and scheduled policy. The policy suite exercises the lifecycle rearm transition with synthetic rows. It substitutes the upstream identity, readiness, eligibility, comparison and claim integrations. A passing test cannot establish production authority or a committed number.
- An incomplete inventory remains incomplete until reconciled. Verify every authorized root item, descendant, source version, excluded item, retained intake and current document against immutable identifiers. Require identical content hashes before reuse. Keep counts exclusive and separate from job totals. Do not equate outside-pilot files with missing records.
- Verify the first approved pilot case through its ordinary scheduled cycle. A rearm only makes one held lifecycle comparison eligible for retry. Verify that a later scheduled cycle reads the separate clearance and commits one native numbered filing. Retest the same operation after a lost response, revoke the policy during a replay and confirm no extra number, upload, charge, HR link or notification. Require a second genuinely eligible document on the same release without any dispatch or code change.
- In a private environment test changed source, stale fence, revoked permissions, wrong company, unsupported layout, officer edit, duplicate scan, interrupted effect, restart, deadlines, and size boundaries through storage, AI and review. Verify the ledger separately from heartbeat and run completion. Check filing access, search isolation, actual notice delivery, genuine renewal with predecessor and reminder rollover, and file-specific index access, changed publication, stale write rejection and read-back.
- Expand one authorized scope at a time after both filings and all prerequisite checks. Read back another scheduled cycle without release tooling in the loop. Preserve per-scope rollback controls. No successful heartbeat, queue acknowledgment, pending notification, test fixture or proposal counts as a production receipt.
- On error revoke the affected policy, disable the two filing flags, pause the affected stage, fence outdated leases, reconcile by original operation and restore the previous compatible deployment. Keep the evidence, enrollment history, migration history and numbers. Never roll back committed documents by truncation or by resetting a sequence. Use a reviewed forward migration for subsequent schema repairs. Resume only after verifying all retained commitments and a fresh control acknowledgment.

## Master plan checkpoints

| Phase | Evidence required before closure |
|---|---|
| 3 | Original-page qualification and matching catalog/profile, metadata, controlled tags and extraction versions for every enabled variant. |
| 4 | Scoped live authority, two scheduled filing receipts and replay, renewal, reminder, notification, index and access proof. |
| 5 | Approved ownership and unlinked workflow evidence. Employee creation and owner matching are outside this release. |
| 6 | Reconciled history, reviewed corrections, unchanged stored originals, per-version decisions and named exception ownership. |
| 7 | Protected merge, verified deployed revisions, independent controls, scoped expansion and autonomous follow-up cycle. |
