-- Manual DBA provisioning only. Empty tables grant no authority. Do not grant these
-- tables to an application role or to the routine storage/worker identities.
BEGIN;
CREATE TABLE erp_private.reset_20261212_authority (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  reset_id uuid NOT NULL UNIQUE, generation uuid NOT NULL, new_generation uuid NOT NULL,
  CHECK (reset_id <> generation AND generation <> new_generation AND reset_id <> new_generation),
  operator_id bigint NOT NULL REFERENCES public.user_profiles,
  approver_id bigint NOT NULL REFERENCES public.user_profiles CHECK (approver_id <> operator_id),
  company_id bigint NOT NULL CHECK (company_id=1), branch_id bigint NOT NULL CHECK (branch_id=1),
  valid_until timestamptz NOT NULL,
  -- Hash of the restricted independent retention, legal, recovery, rehearsal, external
  -- reference, job reconciliation, fence and old-link revocation evidence bundle.
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  storage_fingerprint text NOT NULL CHECK (storage_fingerprint ~ '^[0-9a-f]{64}$'),
  -- Qualified table names in approved leaf-to-root order, plus protected table digests.
  removal_order text[] NOT NULL CHECK (cardinality(removal_order)>0),
  fingerprints jsonb NOT NULL CHECK (jsonb_typeof(fingerprints)='object')
);
CREATE TABLE erp_private.reset_20261212_receipt (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  reset_id uuid NOT NULL UNIQUE REFERENCES erp_private.reset_20261212_authority(reset_id),
  generation uuid NOT NULL, new_generation uuid NOT NULL,
  manifest_digest text NOT NULL, evidence_sha256 text NOT NULL,
  first_numbers jsonb NOT NULL, removed_rows bigint NOT NULL,
  retained_shared_audits bigint NOT NULL, committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  storage_cursor integer NOT NULL DEFAULT 0 CHECK (storage_cursor>=0),
  storage_phase text NOT NULL DEFAULT 'ready' CHECK (storage_phase IN ('ready','pending','complete'))
);
ALTER TABLE erp_private.reset_20261212_authority ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.reset_20261212_receipt ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.reset_20261212_authority,erp_private.reset_20261212_receipt
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
