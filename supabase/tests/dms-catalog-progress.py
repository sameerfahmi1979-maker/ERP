"""Run catalog scheduling and retry tests in an isolated PG17 lab only.

Reuse the publication fixture's actual signed-session, queue and publication
functions. Source contents and external dispatch receipts are synthetic.
"""
from pathlib import Path
import runpy
import sys

HERE = Path(__file__).resolve().parent
publication = runpy.run_path(str(HERE / "dms-catalog-publication.py"))
fixture = publication["fixture"]

SCHEDULE = """
ALTER TABLE erp_private.dms_pipeline_agent_controls
  ADD COLUMN time_zone text DEFAULT 'UTC', ADD COLUMN daily_time time, ADD COLUMN window_start time,
  ADD COLUMN window_end time, ADD COLUMN max_concurrency integer DEFAULT 1;
ALTER TABLE erp_private.dms_pipeline_agent_runs ADD COLUMN control_version bigint, ADD COLUMN lease_token uuid;
"""

HELPERS = """
SELECT login_as_machine('review');
CREATE FUNCTION poll_catalog() RETURNS jsonb LANGUAGE sql VOLATILE AS $$
  SELECT public.dms_four_catalog_next(1,1,'worker')
$$;
-- Use the nonce returned by the poll, not the latest job on the case.
CREATE FUNCTION submit_claim(claim jsonb,mode text DEFAULT 'activate') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.dms_four_catalog((claim->>'jobId')::bigint,(claim->>'operationId')::uuid,
    (claim->>'fence')::bigint,mode,CASE WHEN mode='defer' THEN
      jsonb_build_object('resultId',claim->'resultId','sourceHash',claim->>'sourceHash','reason','source_unavailable')
      ELSE claim->'proposal' END)->>'state';
EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'PT409' THEN RETURN 'denied';
END $$;
"""

HELD = """
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',lease_until=NULL,lease_owner=NULL;
UPDATE erp_private.dms_pipeline_agent_controls SET
  window_start=(clock_timestamp() AT TIME ZONE 'UTC')::time+interval '1 hour',
  window_end=(clock_timestamp() AT TIME ZONE 'UTC')::time+interval '2 hours' WHERE stage_key='review';
SELECT expect(poll_catalog()->>'state'='idle','claim outside schedule');
UPDATE erp_private.dms_pipeline_agent_controls SET window_start=NULL,window_end=NULL,daily_time='08:00' WHERE stage_key='review';
SELECT expect(poll_catalog()->>'state'='idle','daily claim without running lease');
INSERT INTO erp_private.dms_pipeline_agent_runs(company_id,branch_id,stage_key,status,lease_until,control_version,lease_token)
 VALUES(1,1,'review','running',now()+interval '2 minutes',1,gen_random_uuid());
CREATE TEMP TABLE daily_claim AS SELECT poll_catalog() token;
SELECT expect(token->>'state'='claimed','daily admission') FROM daily_claim;
UPDATE erp_private.dms_pipeline_agent_runs SET lease_until=now() WHERE stage_key='review';
SELECT expect(submit_claim(token)='denied','daily lease expired') FROM daily_claim;
UPDATE erp_private.dms_pipeline_agent_controls SET daily_time=NULL,control_version=2,acknowledged_version=2 WHERE stage_key='review';
SELECT expect(submit_claim(token)='denied','stale control version') FROM daily_claim;
SELECT expect(poll_catalog()->>'state'='claimed','claim under replacement control');
ROLLBACK;
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',lease_until=NULL,lease_owner=NULL;
UPDATE erp_private.dms_catalog_submissions SET analysis_digest='stale' WHERE result_id=31;
SELECT expect(poll_catalog()->>'state'='idle','accepted stale source digest');
SELECT expect((SELECT decision IS NULL AND review_operation IS NULL AND retry_at>clock_timestamp()
  FROM erp_private.dms_catalog_submissions WHERE result_id=31),'digest mismatch did not delay retry');
ROLLBACK;
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',lease_until=NULL,lease_owner=NULL;
DO $$
DECLARE first_claim jsonb; retry_claim jsonb;
BEGIN
  first_claim:=poll_catalog();
  PERFORM expect(first_claim->'proposal'=proposal() AND first_claim->>'state'='claimed','held fill claim');
  PERFORM expect(poll_catalog()->>'state'='idle','unexpired lease duplicated');
  PERFORM expect(submit_claim(first_claim,'defer')='deferred','transient failure must defer');
  PERFORM expect(poll_catalog()->>'state'='idle','deferred work immediately reclaimed');
  PERFORM expect((SELECT decision IS NULL AND decided_at IS NULL AND review_until IS NULL
    AND review_operation IS NULL AND retry_at>clock_timestamp() AND review_fence=(first_claim->>'fence')::bigint
    FROM erp_private.dms_catalog_submissions
    WHERE result_id=31),'transient failure recorded a verdict');
  UPDATE erp_private.dms_catalog_submissions SET retry_at=clock_timestamp()-interval '1 second' WHERE result_id=31;
  retry_claim:=poll_catalog();
  PERFORM expect(retry_claim->>'state'='claimed' AND retry_claim->'proposal'=proposal()
    AND retry_claim->>'operationId'<>first_claim->>'operationId'
    AND (retry_claim->>'fence')::bigint=(first_claim->>'fence')::bigint+1,'retry fence did not advance');
  PERFORM expect(submit_claim(first_claim)='denied','expired approval');
  PERFORM expect(submit_claim(first_claim,'defer')='denied','expired deferral');
  PERFORM expect(submit_claim(retry_claim)='published','retried publication');
  PERFORM expect(poll_catalog()->>'state'='idle','published work reclaimed');
  PERFORM expect((SELECT count(*)=1 AND bool_and(status='blocked' AND stage_key='ai_fill')
    FROM erp_private.dms_pipeline_jobs),'held publication altered workflow');
END $$;
ROLLBACK;
"""

ORDINARY = """
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='completed',outcome='filled',lease_until=NULL,lease_owner=NULL;
UPDATE erp_private.dms_pipeline_cases SET result_id=31,profile_revision=repeat('f',64),policy_revision='p';
INSERT INTO erp_private.dms_pipeline_jobs(company_id,branch_id,case_id,stage_key,revision_id,status,fence,control_version)
  VALUES (1,1,1,'review',31,'pending',1,1);
SELECT expect(poll_catalog()->>'state'='idle','stole ordinary pending review');
UPDATE erp_private.dms_pipeline_jobs SET status='completed',outcome='approved' WHERE stage_key='review';
SELECT expect(poll_catalog()->>'state'='idle','terminal review was reopened');
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',effect_pending=true WHERE stage_key='review';
SELECT expect(poll_catalog()->>'state'='idle','unsettled effect was bypassed');
UPDATE erp_private.dms_pipeline_jobs SET effect_pending=false,revision_id=32 WHERE stage_key='review';
SELECT expect(poll_catalog()->>'state'='idle','different review revision');
UPDATE erp_private.dms_pipeline_jobs SET revision_id=31 WHERE stage_key='review';
INSERT INTO erp_private.dms_four_filing_actions VALUES(1);
SELECT expect(poll_catalog()->>'state'='idle','filing action already present');
DELETE FROM erp_private.dms_four_filing_actions;
CREATE TEMP TABLE ordinary_claim AS SELECT poll_catalog() AS token;
SAVEPOINT prior_grant;
RESET request.jwt.claims;
DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=101;
SELECT login_as_machine('review');
SELECT expect(submit_claim(token)='denied','revoked grant at approval') FROM ordinary_claim;
ROLLBACK TO prior_grant;
DO $$
DECLARE claim jsonb;
BEGIN
  SELECT token INTO STRICT claim FROM ordinary_claim;
  PERFORM expect(claim->>'state'='claimed' AND claim->'proposal'=proposal(),'held ordinary review starved');
  PERFORM expect(poll_catalog()->>'state'='idle','ordinary case double claimed');
  UPDATE erp_private.dms_pipeline_jobs SET status='completed',outcome='approved' WHERE stage_key='review';
  PERFORM expect(submit_claim(claim)='denied','approval after terminal transition');
  UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held' WHERE stage_key='review';
  UPDATE erp_private.dms_pipeline_jobs SET fence=fence+1 WHERE stage_key='review';
  PERFORM expect(submit_claim(claim)='denied','prior lease survived Review retry');
  UPDATE erp_private.dms_catalog_submissions SET review_until=clock_timestamp()-interval '1 second';
  claim:=poll_catalog();
  PERFORM expect(submit_claim(claim)='published','ordinary held proposal could not publish');
  PERFORM expect((SELECT count(*)=1 FROM erp_private.dms_catalog_publications WHERE result_id=31),'publication missing');
  PERFORM expect((SELECT count(*)=2 AND bool_and(NOT effect_pending AND
    ((stage_key,status,outcome) IN (('ai_fill','completed','filled'),('review','blocked','held'))))
    FROM erp_private.dms_pipeline_jobs),'catalog approval rewrote workload');
END $$;
ROLLBACK;
"""

FAIRNESS = """
-- More stale proposals than fit the old 16-row poll. These cases are scoped
-- to the correct batch but have no proved analysis, so none may publish.
BEGIN;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',lease_until=NULL,lease_owner=NULL;
CREATE TEMP TABLE stale AS SELECT n,repeat(md5(n::text),2) AS h FROM generate_series(100,119) n;
UPDATE erp_private.dms_r3_batches SET retained=retained||(SELECT jsonb_object_agg(n::text,h) FROM stale);
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,status,intake_status,
  is_duplicate,temp_storage_path,sha256_hash,ai_result_id)
  SELECT n,1,1,'uploaded','review_pending',false,'mock-'||n,h,n FROM stale;
INSERT INTO public.dms_ai_extraction_results(id,upload_session_id,raw_response_json)
  SELECT n,n,'{}' FROM stale;
INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,intake_id,original_hash)
  SELECT 1,1,'native:'||n,h,n,h FROM stale;
INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome)
  SELECT id,1,1,'ai_fill',0,'blocked','held' FROM erp_private.dms_pipeline_cases WHERE intake_id>=100;
INSERT INTO erp_private.dms_catalog_submissions(result_id,job_id,case_id,company_id,branch_id,intake_id,
  source_hash,source_key,analysis_digest,proposer,proposal,created_at)
  SELECT n,j.id,c.id,1,1,n,h,'source','stale',7,proposal()||jsonb_build_object('resultId',n,'sourceHash',h),
    now()-interval '1 hour' FROM stale JOIN erp_private.dms_pipeline_cases c ON c.intake_id=n
    JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id;
DO $$
DECLARE claim jsonb;
BEGIN
  FOR attempt IN 1..3 LOOP
    claim:=poll_catalog();
    EXIT WHEN claim->>'state'='claimed';
  END LOOP;
  PERFORM expect(claim->>'state'='claimed' AND claim->>'resultId'='31','stale prefix starved valid work');
  PERFORM expect(EXISTS(SELECT FROM erp_private.dms_catalog_submissions WHERE result_id>=100
    AND decision IS NULL AND retry_at>clock_timestamp() AND review_operation IS NULL),'stale work not delayed');
  PERFORM expect(NOT EXISTS(SELECT FROM erp_private.dms_catalog_publications),'poll published a master');
END $$;
ROLLBACK;
"""


def setup():
    controls = publication["read"]("20261203111944")
    window = controls[controls.index("create function erp_private.dms_pipeline_in_window("):
                      controls.index("create function erp_private.dms_pipeline_next_due(")]
    return "\n".join([publication["setup"](), SCHEDULE, window, "CREATE TABLE erp_private.dms_four_filing_actions(case_id bigint);",
                       publication["read"]("20261214110000"),
                       HELPERS, HELD, ORDINARY, FAIRNESS])


def main(scratch):
    sql = setup()
    fixture.ROOT = scratch.resolve(strict=True)
    name = "dms-catalog-progress"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"], input=sql, encoding="utf8", capture_output=True, timeout=60)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        print("PG17.10 held Fill, blocked Review, deferral, stale fences and queue fairness passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
