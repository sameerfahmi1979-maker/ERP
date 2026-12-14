"""Isolated PG17.10. Exercises the real grant, claim and publication migrations.
Storage evidence, review-draft status and profile hash inputs are synthetic."""
from pathlib import Path
import runpy
import sys

HERE = Path(__file__).resolve().parent
auth = runpy.run_path(str(HERE / "dms-catalog-worker-authority.py"))
fixture = auth["fixture"]


def read(prefix):
    return next((HERE.parent / "migrations").glob(prefix + "_*.sql")).read_text(encoding="utf8")


def setup():
    raw = read("20260614192000")
    tables = ["CREATE TABLE " + name + " (" + raw.split("CREATE TABLE IF NOT EXISTS " + name + " (")[1]
              .split(");")[0] + ");" for name in ["dms_document_categories", "dms_document_types",
                                                 "dms_metadata_definitions", "dms_tags"]]
    return "\n".join(["SET client_encoding='UTF8';", auth["setup"](), *tables, read("20260622102000"),
                      SOURCE, read("20261214083000"), read("20261214083100"), read("20261214083200"), CHECKS])


SOURCE = """
ALTER TABLE public.owner_companies ADD COLUMN legal_name_en text, ADD COLUMN legal_name_ar text;
ALTER TABLE public.dms_document_types ADD COLUMN is_renewable boolean, ADD COLUMN ai_active_preparation_profile jsonb;
ALTER TABLE public.dms_upload_sessions ADD COLUMN discarded_at timestamptz, ADD COLUMN review_status text DEFAULT 'pending',
  ADD COLUMN approve_run_id uuid, ADD COLUMN batch_draft_operation_id uuid, ADD COLUMN duplicate_document_id bigint;
UPDATE public.dms_upload_sessions SET ai_result_id=31,intake_status='review_pending';
CREATE TABLE erp_private.global_approval_policies(status text,definition jsonb);
CREATE TABLE public.dms_intake_review_values(upload_session_id bigint);
CREATE TABLE public.dms_ai_extraction_results(id bigint PRIMARY KEY,upload_session_id bigint,
  suggested_document_type_id bigint,raw_response_json jsonb,review_action text,reviewed_by bigint);
INSERT INTO public.dms_ai_extraction_results VALUES (31,19,NULL,'{"dmsFourFill":{"firstInputDigest":"first"}}');
CREATE TABLE erp_private.f07_intake_analyses(result_id bigint,upload_session_id bigint,actor_id bigint,
  publication_claim_at timestamptz,analysis_digest text,source_sha256 text);
INSERT INTO erp_private.f07_intake_analyses VALUES(31,19,7,now(),'analysis',repeat('c',64));
CREATE TABLE erp_private.dms_four_fill_dispatches(job_id bigint,intake_id bigint,claim_at timestamptz,
  phase text,source_hash text,input_digest text);
INSERT INTO erp_private.dms_four_fill_dispatches SELECT 1,19,publication_claim_at,'analysis_first',source_sha256,'first'
  FROM erp_private.f07_intake_analyses;
CREATE TABLE erp_private.dms_machine_dispatches(operation_id uuid,company_id bigint,branch_id bigint,
  phase text,original_hash text,source_key text,settled_at timestamptz);
INSERT INTO erp_private.dms_machine_dispatches SELECT operation_id,1,1,'analysis_first',repeat('c',64),'source',now()
  FROM erp_private.dms_pipeline_jobs;
CREATE FUNCTION erp_private.dms_pipeline_result_proof(public.dms_upload_sessions,bigint) RETURNS boolean LANGUAGE sql
  AS $$ SELECT $1.ai_result_id=$2 $$;
CREATE FUNCTION erp_private.dms_catalog_intake_free(public.dms_upload_sessions,bigint) RETURNS boolean LANGUAGE sql
  AS $$ SELECT true $$;
CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft(bigint) RETURNS boolean LANGUAGE sql
  AS $$ SELECT EXISTS(SELECT FROM public.dms_intake_review_values WHERE upload_session_id=$1) $$;
CREATE FUNCTION erp_private.f07_intake_analysis_digest(public.dms_ai_extraction_results) RETURNS text LANGUAGE sql
  AS $$ SELECT 'analysis'::text $$;
CREATE FUNCTION erp_private.ai_mod04_type_schema_hash(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('b',64) $$;
CREATE FUNCTION erp_private.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('f',64) $$;
"""

CHECKS = """
SELECT expect(NOT has_function_privilege(r,'public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)','EXECUTE'),
  'unexpected rpc grant') FROM unnest(ARRAY['anon','service_role']) r;
SELECT expect(NOT has_table_privilege(r,'erp_private.dms_catalog_publications','SELECT,INSERT,UPDATE,DELETE'),
  'unexpected direct grant') FROM unnest(ARRAY['anon','authenticated','service_role']) r;
CREATE FUNCTION proposal() RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"typeId":null,"resultId":31,
 "category":{"code":"SAFETY","nameEn":"Safety","nameAr":"السلامة","description":"Workplace safety records"},
 "type":{"code":"SITE_PERMIT","nameEn":"Site permit","nameAr":"إذن الموقع","description":"Evidence of site access",
    "confidentiality":"company","categoryCode":"SAFETY","requiresExpiry":true,"renewable":false},
 "aliases":["Worksite pass"],"tags":[{"nameEn":"Site permit","nameAr":"إذن الموقع"}]}'::jsonb ||
 jsonb_build_object('sourceHash',repeat('c',64),'layout',repeat('a',64),'metadata',
    jsonb_build_array(erp_private.dms_catalog_field_template('permit_number')||'{"order":10}'::jsonb))
$$;
CREATE FUNCTION act(mode text,data jsonb DEFAULT proposal(),f bigint DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE claim record;
BEGIN
  SELECT j.id, coalesce(x.review_operation,j.operation_id) AS op,
    coalesce(f,nullif(x.review_fence,0),j.fence) AS fence INTO claim
    FROM erp_private.dms_pipeline_jobs j LEFT JOIN erp_private.dms_catalog_submissions x ON x.job_id=j.id
    ORDER BY j.id DESC LIMIT 1;
  RETURN public.dms_four_catalog(claim.id,claim.op,claim.fence,mode,data);
EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'PT409' THEN RETURN '{"state":"denied"}'; END $$;
SELECT login_as_machine('ai_fill');
SELECT expect(act('propose',proposal(),4)->>'state'='denied','stale fence');
SELECT expect(act('propose',proposal()||jsonb_build_object('sourceHash',repeat('a',64)))->>'state'='denied','wrong original');
SELECT expect(act('propose')->>'state'='proposed','proposal');
SELECT expect(act('propose')->>'state'='proposed','proposal recovery');
SELECT expect(act('activate')->>'state'='denied','self approval');
SELECT expect(NOT EXISTS(SELECT FROM public.dms_document_types),'unverified master');
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',lease_until=NULL,lease_owner=NULL;
SELECT login_as_machine('review');
SELECT expect(public.dms_four_catalog_next(1,1,'worker')->'proposal'=proposal(),'held proposal');
SELECT expect(public.dms_four_catalog_next(1,1,'worker')->>'state'='idle','duplicate claim');
SELECT expect(act('activate',proposal(),2)->>'state'='denied','obsolete catalog fence');
SELECT expect(act('activate',proposal()-'tags')->>'state'='denied','unmatched proposal');
INSERT INTO public.dms_intake_review_values VALUES(19);
SELECT expect(act('activate')->>'state'='denied','officer draft');
DELETE FROM public.dms_intake_review_values;
SAVEPOINT original;
UPDATE erp_private.f07_intake_analyses SET analysis_digest='changed';
SELECT expect(act('activate')->>'state'='denied','changed digest');
ROLLBACK TO original;
UPDATE public.dms_upload_sessions SET duplicate_document_id=47;
SELECT expect(act('activate')->>'state'='denied','new duplicate');
ROLLBACK TO original;
SAVEPOINT granted;
RESET request.jwt.claims;
DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=101;
SELECT login_as_machine('review');
SELECT expect(act('activate')->>'state'='denied','revoked approval');
ROLLBACK TO granted;
SELECT expect(act('activate')='{"state":"published","replay":true}'::jsonb,'catalog activation');
SELECT expect(act('activate')->>'state'='published','lost reply');
SELECT expect((SELECT count(*)=1 FROM erp_private.dms_catalog_publications),'duplicate activation');
SELECT expect((SELECT count(*)=1 FROM public.dms_metadata_definitions),'missing metadata');
SELECT expect((SELECT count(*)=1 FROM public.dms_tags),'missing tag');
SELECT expect(public.dms_four_catalog_aliases(job_id,review_operation,review_fence)#>>'{0,aliases,0}'='Worksite pass',
 'alias read') FROM erp_private.dms_catalog_submissions;
ROLLBACK;
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='completed',lease_until=NULL,lease_owner=NULL;
UPDATE erp_private.dms_pipeline_cases SET result_id=31,profile_revision=repeat('f',64),policy_revision='p';
INSERT INTO erp_private.dms_pipeline_jobs(company_id,branch_id,case_id,stage_key,revision_id,status,fence,
 lease_owner,lease_until,control_version) VALUES(1,1,1,'review',31,'processing',1,'worker',now()+interval '5 minutes',1);
SELECT login_as_machine('review');
SELECT expect(act('inspect')->'proposal'=proposal(),'ordinary review');
SELECT expect(act('activate')->>'state'='published','ordinary review approval');
ROLLBACK;
"""


def main(scratch):
    fixture.ROOT = scratch.resolve(strict=True)
    name = "dms-catalog-publication"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"], input=setup(), encoding="utf8", capture_output=True, timeout=50)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        print("PG17.10 AI Fill, ordinary and held Review, publication, revocation and idempotency passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
