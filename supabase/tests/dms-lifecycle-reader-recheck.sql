\set ON_ERROR_STOP on
-- Reuse the previous isolated peer suite, including its empty-DB guard.
\ir dms-lifecycle-peer-recheck.sql
ALTER TABLE erp_private.dms_pipeline_jobs ADD COLUMN operation_id uuid DEFAULT gen_random_uuid();
CREATE TABLE erp_private.dms_machine_dispatches(operation_id uuid,reservation uuid,settled_at timestamptz);
CREATE TABLE erp_private.dms_catalog_submissions(case_id bigint,result_id bigint,decision text,review_until timestamptz);
CREATE FUNCTION erp_private.dms_r3_compare_document(bigint,bigint,bigint,bigint,text)
RETURNS jsonb LANGUAGE sql AS $$SELECT '{"comparison":"clear","evidenceHash":"new"}'::jsonb$$;
\ir ../migrations/20261214112500_dms_lifecycle_reader_recheck.sql
BEGIN;
INSERT INTO erp_private.dms_pipeline_jobs VALUES
 (11,9,7,8,'lifecycle',100,'blocked','held',1,'{"reason":"lifecycle_comparison_incomplete"}',8,now()-interval '3 minutes');
INSERT INTO erp_private.dms_pipeline_cases VALUES(9,7,8,91,100,repeat('a',64),true,true,'profile');
INSERT INTO public.dms_upload_sessions VALUES(91,7,8,100,repeat('a',64));
INSERT INTO public.dms_ai_extraction_results VALUES
 (100,91,4,now()-interval '4 minutes','{}','{}');
INSERT INTO erp_private.dms_intake_agent_reviews VALUES (7,8,91,100,'held',repeat('a',64));
DO $test$
DECLARE mutation text;
BEGIN
 FOREACH mutation IN ARRAY ARRAY[
  'UPDATE erp_private.flags SET allowed=false','UPDATE erp_private.flags SET draft=true','UPDATE erp_private.flags SET proof=false',
  'UPDATE erp_private.dms_pipeline_jobs SET attempt=5','UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true',
  'UPDATE erp_private.dms_pipeline_jobs SET receipt=''{}''','UPDATE erp_private.dms_pipeline_jobs SET status=''completed''',
  'UPDATE erp_private.dms_pipeline_jobs SET updated_at=clock_timestamp()',
  'UPDATE erp_private.dms_pipeline_jobs SET lease_until=clock_timestamp()',
  'UPDATE erp_private.dms_pipeline_cases SET source_available=false',
  'UPDATE erp_private.dms_pipeline_cases SET branch_id=2',
  'UPDATE public.dms_upload_sessions SET document_id=111',
  'UPDATE public.dms_upload_sessions SET sha256_hash=repeat(''b'',64)',
  'UPDATE public.dms_ai_extraction_results SET reviewed_by=8',
  'INSERT INTO erp_private.dms_four_filing_actions VALUES(9)',
  'INSERT INTO erp_private.dms_machine_dispatches SELECT operation_id,gen_random_uuid(),null FROM erp_private.dms_pipeline_jobs',
  'INSERT INTO erp_private.dms_catalog_submissions VALUES(9,100,NULL,now()+interval ''1 hour'')',
  'INSERT INTO erp_private.dms_pipeline_jobs VALUES(12,9,7,8,''review'',100,''processing'')'
 ] LOOP
   BEGIN
     EXECUTE mutation;
     PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
     IF EXISTS(SELECT FROM erp_private.dms_lifecycle_reader_rechecks) THEN RAISE EXCEPTION 'Unsafe requeue %',mutation; END IF;
     RAISE SQLSTATE 'ZX001';
   EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
   END;
 END LOOP;
 PERFORM public.dms_agent_queue_claim('review',7,8,'test',1);
 PERFORM public.dms_agent_queue_claim('lifecycle',7,9,'test',1);
 IF EXISTS(SELECT FROM erp_private.dms_lifecycle_reader_rechecks) THEN RAISE EXCEPTION 'Wrong worker or branch'; END IF;
 PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
 IF NOT EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status='retry' AND attempt=1 AND fence=8)
    OR NOT EXISTS(SELECT FROM erp_private.dms_lifecycle_reader_rechecks WHERE cause='reader_revision' AND prior_fence=8)
 THEN RAISE EXCEPTION 'Incomplete comparison blocked by held Review'; END IF;
 UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',fence=9,updated_at=now()-interval '3 minutes';
 PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
 IF EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status='retry') THEN RAISE EXCEPTION 'Duplicate retry'; END IF;
 UPDATE erp_private.dms_intake_agent_reviews SET state='verified';
 UPDATE erp_private.dms_pipeline_jobs SET status='completed',outcome='clear',
   receipt='{"verdict":{"comparison":"clear","evidenceHash":"new"}}';
 PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
 IF EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status='retry') THEN RAISE EXCEPTION 'Valid clearance changed'; END IF;
 UPDATE erp_private.dms_pipeline_jobs SET receipt='{"verdict":{"comparison":"clear","evidenceHash":"old"}}';
 PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
 IF NOT EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status='retry')
    OR NOT EXISTS(SELECT FROM erp_private.dms_lifecycle_reader_rechecks WHERE cause='stale_clear' AND prior_fence=9)
 THEN RAISE EXCEPTION 'Stale clearance not rechecked'; END IF;
END
$test$;
ROLLBACK;
