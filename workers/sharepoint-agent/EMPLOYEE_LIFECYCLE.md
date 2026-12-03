# EMP-0001 lifecycle worker

The worker has an opt-in employee_lifecycle mode. It discovers files under one explicitly released employee folder. Intake admission, transfer, AI Fill, verification, filing and renewal preparation use separate lanes. The filing lane makes one numbered operation at a time and records completion after the native DMS document and original are visible through the authorized document read path.

## Deployment inputs

- A dedicated Railway service running this image with a durable mounted database at **EMPLOYEE_LIFECYCLE_DB_FILE**. Share the file across restarts of this service. The database binds to one campaign, folder, company and expiry.
- Set **AGENT_MODE** to employee_lifecycle and configure **EMPLOYEE_LIFECYCLE_ENABLED**, **EMPLOYEE_LIFECYCLE_CAMPAIGN_ID**, **EMPLOYEE_LIFECYCLE_FOLDER_ID** and **EMPLOYEE_LIFECYCLE_UNTIL** in UTC. Use the existing Graph credentials and continuous **AGENT_DMS_PILOT** settings with the restricted intake account. The campaign rejects the shared HR root.
- Mount **EMPLOYEE_LIFECYCLE_POLICY_FILE** and **EMPLOYEE_LIFECYCLE_SIGNATURE_FILE** (raw Ed25519 signature), and configure **EMPLOYEE_LIFECYCLE_POLICY_PUBLIC_KEY** (PEM). Keep the signed policy, private data and credentials out of the worker image.
- Configure **EMPLOYEE_LIFECYCLE_FILING_AUTH_USER_ID**, **EMPLOYEE_LIFECYCLE_FILING_EMAIL** and **EMPLOYEE_LIFECYCLE_FILING_PASSWORD** for a separate authorized native DMS account in the exact scope. The scoped native approval flow uses its own numbering checks. Without this account and exact release, intake can finish AI Fill and be held for review.

## Policy and recovery

The admission release pins the Graph item, version and SHA-256. A replacement campaign may authorize a previously discarded admission with independently reconciled discard receipt, previous operation and intake identity. A restart within a campaign reuses its operation ID. Reconcile an unknown native result using that same request.

A filing release also pins the native intake, extraction result, DMS type, review fingerprint, exact extracted values, source, company and credential comparison. The first decision profile is an independently reviewed H₂S Level 2 certificate. Include the exact authorized reviewer's native source confirmation in the signed release. Restarting with an updated signed release for the same campaign can return a release-related hold to verification without another upload.

The worker requires an exact existing original before a duplicate skip. Renewal preparation needs two approved current originals for the same verified subject and a later printed expiry. The replacement goes to the native renewal request for independent officer fulfilment. Unsupported formats, unreleased document profiles and conflicting evidence have explicit hold reasons. This version holds employee and dependant images for a verified image-admission path.

## Acceptance

Start with one released filing candidate and known duplicate and renewal or exception cases. Verify All Documents visibility, original hash, document number, approval receipt, replay, denied scope and independent renewal confirmation. The local integration tests use actual policy, queue and stage code against synthetic source and native HTTP transport.

Disable the dedicated deployment to stop the service. A remote operation dispatched before the stop may still commit. Reconcile its retained receipt before restarting or discarding the upload. Keep the campaign database and existing receipts until every affected case has a verified outcome.
