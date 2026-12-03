# EMP-0001 lifecycle worker

The worker has an opt-in employee_lifecycle mode. It discovers files under one explicitly released employee folder. Intake admission, transfer, AI Fill, verification, filing and renewal preparation use separate lanes. The filing lane makes one numbered operation at a time and records completion after the native DMS document and original are visible through the authorized document read path.

## Deployment inputs

- A dedicated Railway service running this image with a durable mounted database at **EMPLOYEE_LIFECYCLE_DB_FILE**. Share the file across restarts of this service. The database binds to one campaign, folder, company and expiry.
- Set **AGENT_MODE** to employee_lifecycle and configure **EMPLOYEE_LIFECYCLE_ENABLED**, **EMPLOYEE_LIFECYCLE_CAMPAIGN_ID**, **EMPLOYEE_LIFECYCLE_FOLDER_ID** and **EMPLOYEE_LIFECYCLE_UNTIL** in UTC. Use the existing Graph credentials and continuous **AGENT_DMS_PILOT** settings with the restricted intake account. The campaign rejects the shared HR root.
- Set **EMPLOYEE_LIFECYCLE_EMPLOYEE_ID** to the verified existing ERP employee for a campaign that binds original documents or scans to a subject. The signed employee and dependant bindings must match this campaign employee, company and branch.
- Mount **EMPLOYEE_LIFECYCLE_POLICY_FILE** and **EMPLOYEE_LIFECYCLE_SIGNATURE_FILE** (raw Ed25519 signature), and configure **EMPLOYEE_LIFECYCLE_POLICY_PUBLIC_KEY** (PEM). Keep the signed policy, private data and credentials out of the worker image.
- Configure **EMPLOYEE_LIFECYCLE_FILING_AUTH_USER_ID**, **EMPLOYEE_LIFECYCLE_FILING_EMAIL** and **EMPLOYEE_LIFECYCLE_FILING_PASSWORD** for a separate authorized native DMS account in the exact scope. The scoped native approval flow uses its own numbering checks. Without this account and exact release, intake can finish AI Fill and be held for review.

## Policy and recovery

The admission release pins the Graph item, version, MIME type and SHA-256. The worker verifies the byte length and ancestry before and after fetching the original. Document scans can be admitted as JPEG or PNG when the release identifies the format, purpose and verified subject. A replacement campaign may authorize a previously discarded admission with an independently reconciled discard receipt, previous operation and intake identity. The worker reuses operation IDs across restarts. Publish policy updates with a higher signed generation. Changing the generation fences the old leases.

A filing release pins the native intake, extraction result, DMS type, review fingerprint, exact extracted values, source, company and credential comparison. The worker checks that the current ERP type and metadata definitions agree with the released profile and holds types that require formal approval. Each generic filing field needs citation evidence from the exact original. Include the authorized reviewer's native source confirmation in the release. On restart, a new signed release can return an eligible hold to its retained intake or verification checkpoint.

The worker checks the current existing original for exact duplicates. A different scan also needs signed evidence that both originals are the same credential. Renewal preparation requires two approved current originals for the same verified subject and a strictly later printed expiry. CICPA renewal also binds the printed scope, sponsor and normalized locations. The replacement goes to a native renewal request for independent officer fulfilment. Recovery uses the original create or submit operation and expected revision.

Unsupported formats, unsigned declarations, unreleased profiles and conflicting evidence have explicit hold reasons. Generated notes and OCR sidecars can be identified by signed dispositions. Portraits await the native registered-photo evidence path. Dependant documents await an independently verified relationship and supported native document-type mapping. The campaign accounts for these sources in its checkpoint.

## Acceptance

Start with one released filing candidate and known duplicate and renewal or exception cases. Verify All Documents visibility, original hash, document number, approval receipt, replay, denied scope and independent renewal confirmation. The local integration tests use actual policy, queue and stage code against synthetic source and native HTTP transport.

Disable the dedicated deployment to stop the service. A remote operation dispatched before the stop may still commit. Reconcile its retained receipt before restarting or discarding the upload. Keep the campaign database and existing receipts until every affected case has a verified outcome.
