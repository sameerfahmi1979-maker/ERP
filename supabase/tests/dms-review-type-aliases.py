"""Review alias fixture with real machine, queue, storage-proof and exact claim guards."""
from pathlib import Path
import hashlib
import runpy
import sys

HERE = Path(__file__).resolve().parent
AUTH = runpy.run_path(str(HERE / "dms-catalog-worker-authority.py"))
MIGRATIONS = HERE.parent / "migrations"
MIGRATION = MIGRATIONS / "20261215121500_dms_review_type_aliases.sql"

SOURCE = """
ALTER TABLE public.owner_companies ADD COLUMN legal_name_en text, ADD COLUMN legal_name_ar text;
ALTER TABLE public.dms_upload_sessions ADD COLUMN uploaded_by bigint DEFAULT 6,
  ADD COLUMN discarded_at timestamptz, ADD COLUMN duplicate_document_id bigint,
  ADD COLUMN review_status text DEFAULT 'pending', ADD COLUMN ai_job_id bigint DEFAULT 41;
CREATE TABLE public.dms_intake_review_values(upload_session_id bigint);
CREATE TABLE public.dms_ai_extraction_results(id bigint,upload_session_id bigint,job_id bigint,
  ai_status text,document_id bigint,suggested_document_type_id bigint,review_action text,
  reviewed_by bigint,raw_response_json jsonb);
INSERT INTO public.dms_ai_extraction_results VALUES(31,19,41,'pending_review',NULL,12,NULL,NULL,
  jsonb_build_object('dmsFourFill',jsonb_build_object('profileRevision',repeat('f',64))));
UPDATE public.dms_upload_sessions SET ai_result_id=31,intake_status='review_pending';
CREATE TABLE public.dms_document_categories(id bigint,is_active boolean,deleted_at timestamptz);
INSERT INTO public.dms_document_categories VALUES(1,true,NULL);
CREATE TABLE public.dms_document_types(id bigint PRIMARY KEY,type_code text,category_id bigint,is_active boolean,
  deleted_at timestamptz,default_confidentiality text,ai_active_preparation_profile jsonb,ai_preparation_profile jsonb);
INSERT INTO public.dms_document_types VALUES(12,'TEST',1,true,NULL,'hr'),(13,'OTHER',1,true,NULL,'hr');
CREATE TABLE erp_private.ai_mod04_profile_revisions(document_type_id bigint,configuration jsonb);
CREATE FUNCTION erp_private.ai_mod04_profile_current(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.ai_mod04_type_schema_hash(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('f',64) $$;
CREATE FUNCTION erp_private.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('f',64) $$;
CREATE FUNCTION erp_private.f07_intake_analysis_digest(public.dms_ai_extraction_results)
  RETURNS text LANGUAGE sql AS $$ SELECT 'analysis' $$;
CREATE FUNCTION erp_private.f07_intake_source_row(public.dms_upload_sessions)
  RETURNS text LANGUAGE sql AS $$ SELECT 'fixture' $$;
CREATE SCHEMA storage;
CREATE TABLE storage.objects(id bigint,bucket_id text,name text,version text,updated_at timestamptz);
INSERT INTO storage.objects VALUES(17,'dms-temp','mock','v1',now());
CREATE TABLE erp_private.f07_intake_sources AS SELECT 19::bigint upload_session_id,repeat('c',64) sha256,
  'fixture'::text source,id object_id,version object_version,updated_at object_updated_at FROM storage.objects;
CREATE TABLE erp_private.f07_intake_analyses AS SELECT 19::bigint upload_session_id,31::bigint result_id,
  41::bigint job_id,7::bigint actor_id,now() publication_claim_at,'analysis'::text analysis_digest,
  repeat('c',64) source_sha256,id object_id,version object_version,updated_at object_updated_at FROM storage.objects;
CREATE TABLE erp_private.dms_intake_publication_receipts AS SELECT upload_session_id,result_id,job_id,actor_id,
  publication_claim_at claim_at FROM erp_private.f07_intake_analyses;
UPDATE erp_private.dms_pipeline_cases SET result_id=31,profile_managed=true,
  profile_revision=repeat('f',64),policy_revision='test';
INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,
  fence,lease_owner,lease_until,control_version)
  VALUES(1,1,1,'review',31,'processing',4,'worker',now()+interval '5 minutes',1);
CREATE TABLE erp_private.dms_intake_agent_reviews(company_id bigint,branch_id bigint,intake_id bigint,result_id bigint,
  exact_job_id bigint,exact_job_fence bigint,exact_source_sha256 text,actor_id bigint,state text,
  claim_token uuid,operation_id uuid,lease_until timestamptz,provider_started_at timestamptz);
INSERT INTO erp_private.dms_intake_agent_reviews VALUES(1,1,19,31,2,4,repeat('c',64),3,'checking',
  gen_random_uuid(),NULL,now()+interval '4 minutes',NULL);
CREATE TABLE erp_private.dms_catalog_publications(result_id bigint,type_id bigint,company_id bigint,branch_id bigint,
  withdrawn_at timestamptz,qualification_digest text,family_key text);
"""

CHECKS = """
BEGIN;
INSERT INTO erp_private.dms_catalog_publications
  SELECT n,CASE WHEN n=5 THEN 13 ELSE 12 END,CASE WHEN n=3 THEN 6 ELSE 1 END,
    CASE WHEN n=2 THEN 8 ELSE 1 END,CASE WHEN n=4 THEN now() END,repeat('a',64),
    encode(sha256(convert_to(CASE WHEN n=6 THEN 'OLD' ELSE 'TEST' END,'UTF8')),'hex')
  FROM generate_series(1,7) n;
INSERT INTO erp_private.dms_catalog_aliases
  SELECT erp_private.dms_catalog_key(label),label,CASE WHEN n=5 THEN 13 ELSE 12 END,n FROM (VALUES
    (1,'Registration Certificate'),(2,'Another Branch'),(3,'Another Company'),(4,'Withdrawn'),
    (5,'Other Type'),(6,'Old Family'),(7,'Restricted 12345')) a(n,label);
CREATE FUNCTION aliases_for(target bigint DEFAULT 12,op uuid DEFAULT NULL,fence bigint DEFAULT 4,
  result_id bigint DEFAULT 31,source_hash text DEFAULT repeat('c',64)) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.dms_four_review_aliases(2,coalesce(op,(SELECT operation_id FROM erp_private.dms_pipeline_jobs WHERE id=2)),
    fence,result_id,source_hash,target);
EXCEPTION WHEN insufficient_privilege THEN RETURN NULL;
END $$;
SELECT expect(NOT has_function_privilege(r,'public.dms_four_review_aliases(bigint,uuid,bigint,bigint,text,bigint)',
  'EXECUTE'),'unexpected RPC exposure') FROM unnest(ARRAY['anon','service_role']) r;
-- A scoped read must survive retirement of Review's old writer capability.
RESET request.jwt.claims;
DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=101;
SELECT login_as_machine('ai_fill');
SELECT expect(aliases_for() IS NULL,'Fill read Review alias');
SELECT login_as_machine('review','service_role');
SELECT expect(aliases_for() IS NULL,'service-role bypass');
SELECT login_as_machine('review');
SELECT expect(aliases_for()='{"typeId":12,"aliases":["Registration Certificate"]}','incorrect alias scope');
SELECT expect(aliases_for(13) IS NULL AND aliases_for(op=>gen_random_uuid()) IS NULL AND aliases_for(fence=>3) IS NULL
  AND aliases_for(result_id=>32) IS NULL AND aliases_for(source_hash=>repeat('b',64)) IS NULL,'wrong inputs accepted');
UPDATE erp_private.dms_intake_agent_reviews SET provider_started_at=now();
SELECT expect(aliases_for()='{"typeId":12,"aliases":["Registration Certificate"]}','dispatch recheck');
COMMIT;
BEGIN;
UPDATE erp_private.dms_catalog_publications SET withdrawn_at=now();
SELECT expect(aliases_for()='{"typeId":12,"aliases":[]}','withdrawn alias disclosed');
ROLLBACK;
"""

DENIALS = {
    "wrong session": AUTH["DENIALS"]["wrong session"],
    "expired machine": "UPDATE erp_private.dms_machine_sessions SET access_expires_at=now() WHERE stage='review'",
    "missing preview": "DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=4",
    "missing HR read": "DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=5",
    "revoked policy": "UPDATE erp_private.dms_standing_worker_policies SET enabled=false,revoked_by=1,revoked_at=now() WHERE stage='review'",
    "paused": "UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='review'",
    "wrong source": "UPDATE erp_private.agent_connections SET drive_id='changed'",
    "changed hash": "UPDATE public.dms_upload_sessions SET sha256_hash=repeat('a',64)",
    "object replaced": "UPDATE storage.objects SET version='v2'",
    "wrong type": "UPDATE public.dms_ai_extraction_results SET suggested_document_type_id=13",
    "inactive type": "UPDATE public.dms_document_types SET is_active=false",
    "inactive category": "UPDATE public.dms_document_categories SET is_active=false",
    "restricted type": "UPDATE public.dms_document_types SET default_confidentiality='legal'",
    "missing profile": "UPDATE public.dms_document_types SET ai_preparation_profile='{}'",
    "stale Fill": "UPDATE public.dms_ai_extraction_results SET raw_response_json='{}'",
    "expired lease": "UPDATE erp_private.dms_pipeline_jobs SET lease_until=now() WHERE id=2",
    "expired independent claim": "UPDATE erp_private.dms_intake_agent_reviews SET lease_until=now()",
    "reclaimed": "UPDATE erp_private.dms_intake_agent_reviews SET exact_job_fence=3",
    "completed": "UPDATE erp_private.dms_intake_agent_reviews SET state='verified'",
    "officer draft": "INSERT INTO public.dms_intake_review_values VALUES(19)",
}


def setup():
    def fragment(prefix, start, end):
        raw = next(MIGRATIONS.glob(prefix + "_*.sql")).read_text(encoding="utf8")
        return raw[raw.index(start):raw.index(end)]

    baseline = AUTH["setup"]().replace(AUTH["CHECKS"], "BEGIN;" + AUTH["CHECKS"] + "COMMIT;")
    return "\n".join([
        baseline, AUTH["migration"]("20261215090100_dms_catalog_service_authority.sql"), SOURCE,
        fragment("20261203112000", "CREATE FUNCTION erp_private.dms_pipeline_result_proof(",
                 "CREATE FUNCTION erp_private.dms_pipeline_current_proof("),
        fragment("20261203120003", "CREATE FUNCTION erp_private.dms_intake_agent_exact_guard(",
                 "CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft("),
        fragment("20261214083000", "CREATE FUNCTION erp_private.dms_catalog_key(",
                 "CREATE FUNCTION erp_private.dms_catalog_apply_type("),
        fragment("20261215091200", "CREATE FUNCTION erp_private.dms_r4_profile_state(",
                 "CREATE OR REPLACE FUNCTION erp_private.dms_r3_replay_type("),
        MIGRATION.read_text(encoding="utf8"), CHECKS,
        *(f"BEGIN; {change}; SELECT expect(aliases_for() IS NULL,'{label}'); ROLLBACK;"
          for label, change in DENIALS.items()),
        "SELECT expect(aliases_for() IS NOT NULL,'lost valid claim');",
    ])


def main():
    fixture = AUTH["fixture"]
    fixture.ROOT = Path(r"C:\dev\scratch")
    name = "dms-review-aliases"
    original = MIGRATION.read_bytes()
    script = setup()
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"], input=script, text=True, encoding="utf8",
                        capture_output=True, timeout=45)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        if original != MIGRATION.read_bytes():
            raise RuntimeError("Migration changed during test")
        print("Review type aliases passed", hashlib.sha256(original).hexdigest())


if __name__ == "__main__":
    main()
