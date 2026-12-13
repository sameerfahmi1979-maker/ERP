\set ON_ERROR_STOP on
-- Dedicated disposable PG cluster only. The fixture rejects an existing schema.
-- Test the actual admission guard, acknowledgement, queue and receipt recovery.
-- Auth and the expiry candidate sweep are fixture dependencies.
\ir dms-four-fixture.sql
ALTER TABLE erp_private.f07_single_upload_admissions RENAME TO fixture_admissions;
ALTER TABLE erp_private.f07_verified_temp_uploads RENAME TO fixture_temp_uploads;
ALTER TABLE public.dms_upload_sessions
  ADD session_code text, ADD origin_entity_type text, ADD origin_entity_id bigint,
  ADD updated_at timestamptz, ADD discarded_at timestamptz, ADD approve_run_id bigint;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT id FROM public.user_profiles WHERE auth_user_id=auth.uid()
$$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT auth.jwt()->>'session_id'='fixture'
$$;
CREATE FUNCTION erp_private.upload_session_permission(bigint,text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT FROM public.dms_upload_sessions
    WHERE id=$1 AND owning_company_id=9101 AND owning_branch_id=9111
      AND uploaded_by=public.current_user_profile_id() AND $2='dms.documents.upload')
$$;
\ir ../migrations/20261017144319_f07_verified_temporary_uploads.sql
\ir ../migrations/20261017183329_f07_stable_single_upload_admission.sql
\ir ../migrations/20261203111944_dms_four_agent_controls.sql
\ir ../migrations/20261203112000_dms_four_agent_queue.sql
\ir ../migrations/20261203120005_dms_four_recover_intake.sql
\ir ../migrations/20261211120900_global_dms_intake_reconciliation.sql
\ir ../migrations/20261213080200_dms_r3_manifest_admission.sql
\ir ../migrations/20261213080210_dms_r3_protected_custody.sql

BEGIN;
SET LOCAL statement_timeout='20s';
SET LOCAL request.jwt.claims='{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000011","session_id":"fixture"}';
INSERT INTO erp_private.dms_four_test_principals VALUES(auth.uid(),true);
INSERT INTO erp_private.dms_pipeline_agent_controls(company_id,branch_id,stage_key,worker_id,worker_auth_user_id,
  enabled,mode,control_version,acknowledged_version,paused)
SELECT 9101,9111,stage,'custody',auth.uid(),true,'recommend',1,1,true
  FROM unnest(ARRAY['intake','ai_fill','review','lifecycle']) stage;
INSERT INTO erp_private.dms_r3_batches(company_id,branch_id,source_key,scope_sha256,exclusions_sha256,
  generation,manifest_sha256,mode,versions,retained,valid_until)
SELECT 9101,9111,'tree',repeat('a',64),repeat('b',64),'2',repeat('c',64),'cohort',
  jsonb_object_agg(encode(sha256(convert_to(n::text,'UTF8')),'hex'),encode(sha256(convert_to('c:1','UTF8')),'hex')),
  '{}',now()+interval '20 days' FROM generate_series(1,4) n;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE stage_key='intake';
INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_binding,source_key,source_version,source_item)
SELECT 9101,9111,'tree',jsonb_build_array('tree',n::text)::text,'c:1',
  jsonb_build_object('id',n::text,'version','c:1','kind','file','name','synthetic.pdf','size',128,'mime','application/pdf')
FROM generate_series(1,5) n ORDER BY n;
INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,
  lease_owner,lease_until,fence,control_version,effect_pending,effect_receipt)
SELECT id,9101,9111,'intake',0,'processing','custody',now()+interval '2 minutes',1,1,true,
  jsonb_build_object('originalHash',repeat(id::text,64),'byteCount',128,'mime','application/pdf')
FROM erp_private.dms_pipeline_cases ORDER BY id;
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,uploaded_by,
  temp_storage_path,expires_at)
SELECT n,9101,9111,repeat(n::text,64),9511,'test/'||n,now()+interval '14 days' FROM generate_series(1,5) n;
INSERT INTO storage.objects(bucket_id,name,version,metadata)
SELECT 'dms-temp',temp_storage_path,'v1',jsonb_build_object('size',file_size_bytes,'mimetype',mime_type)
FROM public.dms_upload_sessions;
INSERT INTO erp_private.f07_verified_temp_uploads(upload_session_id,source,actor_id,auth_session_id,object_id,
  object_version,object_updated_at,sha256)
SELECT s.id,erp_private.f07_intake_source_row(s),9511,gen_random_uuid(),o.id,o.version,o.updated_at,s.sha256_hash
FROM public.dms_upload_sessions s JOIN storage.objects o ON o.name=s.temp_storage_path;
INSERT INTO erp_private.f07_single_upload_admissions(actor_id,operation_id,upload_session_id,request)
SELECT 9511,j.operation_id,s.id,jsonb_build_object('operationId',j.operation_id,'authUserId',auth.uid(),
  'scope',jsonb_build_object('companyId',9101,'branchId',9111),'context',NULL,
  'metadata',jsonb_build_object('sha256_hash',s.sha256_hash,'original_filename',s.original_filename,
    'file_size_bytes',s.file_size_bytes,'mime_type',s.mime_type))
FROM public.dms_upload_sessions s JOIN erp_private.dms_pipeline_jobs j ON j.id=s.id;
CREATE FUNCTION pg_temp.ack(i bigint) RETURNS jsonb LANGUAGE sql AS $$
  SELECT erp_private.f07_acknowledge_single_upload(request,i) FROM erp_private.f07_single_upload_admissions
    WHERE upload_session_id=i
$$;
SELECT pg_temp.ack(2); -- no policy, standard expiry must stand
INSERT INTO erp_private.dms_r3_custody_policies(authority_id,company_id,branch_id,binding_sha256,starts_at,ends_at,retain_until)
VALUES(gen_random_uuid(),9101,9111,encode(sha256(convert_to('tree','UTF8')),'hex'),now()-interval '1 day',
  now()+interval '1 day',now()+interval '30 days');
UPDATE public.dms_upload_sessions SET intake_status='discarded',discarded_at=now() WHERE id=3;
UPDATE erp_private.f07_verified_temp_uploads SET sha256=repeat('f',64) WHERE upload_session_id=4;
DO $checks$
DECLARE i bigint; who text;
BEGIN
  FOREACH who IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_table_privilege(who,'erp_private.dms_r3_custody_policies','INSERT,UPDATE,DELETE')
      OR has_table_privilege(who,'erp_private.dms_r3_custody_receipts','INSERT,UPDATE,DELETE')
      OR has_function_privilege(who,'erp_private.dms_r3_protect_ack()','EXECUTE')
    THEN RAISE EXCEPTION 'Exposed custody authority'; END IF;
  END LOOP;
  FOREACH i IN ARRAY ARRAY[3,4,5] LOOP
    BEGIN
      PERFORM pg_temp.ack(i);
      RAISE EXCEPTION 'Accepted invalid custody for %',i;
    EXCEPTION WHEN SQLSTATE 'PT409' OR insufficient_privilege THEN NULL;
    END;
  END LOOP;
  BEGIN
    UPDATE erp_private.dms_pipeline_cases SET source_available=false,source_unavailable_reason='source_version_replaced' WHERE id=1;
    PERFORM pg_temp.ack(1);
    RAISE EXCEPTION 'First custody accepted for superseded source';
  EXCEPTION WHEN SQLSTATE 'PT409' OR insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='intake';
    PERFORM pg_temp.ack(1);
    RAISE EXCEPTION 'First custody accepted while paused';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (pg_temp.ack(1)->>'acknowledged') IS DISTINCT FROM 'true'
  THEN RAISE EXCEPTION 'Missing acknowledgment'; END IF;
  IF (pg_temp.ack(1)->>'acknowledged') IS DISTINCT FROM 'true'
  THEN RAISE EXCEPTION 'Lost acknowledgement cannot be replayed'; END IF;
  BEGIN
    UPDATE erp_private.f07_verified_temp_uploads SET source=source||'{"name":"different.pdf"}'
      WHERE upload_session_id=1;
    PERFORM pg_temp.ack(1);
    RAISE EXCEPTION 'Altered proof accepted at replay';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT count(*) FROM erp_private.dms_r3_custody_receipts)<>1
  THEN RAISE EXCEPTION 'Missing custody'; END IF;
  BEGIN
    UPDATE public.dms_upload_sessions SET expires_at=now()+interval '60 days' WHERE id=1;
    RAISE EXCEPTION 'Arbitrary extension accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$checks$;

UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='intake';
-- Move only the fixture's sweep clock across day 14 while paused.
UPDATE public.dms_upload_sessions SET status='expired'
  WHERE expires_at<now()+interval '15 days' AND status='uploaded' AND discarded_at IS NULL;
DELETE FROM storage.objects o USING public.dms_upload_sessions s
  WHERE s.temp_storage_path=o.name AND s.status='expired';
DO $pause$
BEGIN
  IF EXISTS(SELECT FROM storage.objects WHERE name='test/2')
    OR NOT EXISTS(SELECT FROM public.dms_upload_sessions WHERE id=1 AND status='uploaded'
       AND expires_at=now()+interval '30 days')
    OR public.dms_four_recover_intake('intake',9101,9111,'custody',1,1,1,9511) IS NOT NULL
  THEN RAISE EXCEPTION 'Pause or expiry isolation failed'; END IF;
  BEGIN
    DELETE FROM storage.objects WHERE name='test/1';
    RAISE EXCEPTION 'Protected original deleted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.dms_upload_sessions SET temp_cleaned_at=now() WHERE id=1;
    RAISE EXCEPTION 'Cleaned a protected session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$pause$;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE stage_key='intake';
-- Advance the recovery expiry comparison too. Keep real lease validation,
-- scope, storage and operation checks intact. This fixture rolls back.
DO $clock$
DECLARE body text:=pg_get_functiondef('public.dms_four_recover_intake(text,bigint,bigint,text,bigint,bigint,bigint,bigint)'::regprocedure);
BEGIN
  IF position('s.expires_at > clock_timestamp()' IN body)=0 THEN RAISE EXCEPTION 'Review recovery clock'; END IF;
  EXECUTE replace(body,'s.expires_at > clock_timestamp()',$test$s.expires_at > (now()+interval '15 days')$test$);
END
$clock$;
\echo A lost response cannot reattach an upload taken over or discarded in the meantime
SAVEPOINT before_concurrent_edit;
DO $edits$
DECLARE marker text; receipt jsonb;
BEGIN
  SELECT effect_receipt INTO STRICT receipt FROM erp_private.dms_pipeline_jobs WHERE id=1;
  FOREACH marker IN ARRAY ARRAY['discarded_at','ai_job_id','approve_run_id'] LOOP
    UPDATE public.dms_upload_sessions SET
      discarded_at=CASE WHEN marker='discarded_at' THEN now() END,
      ai_job_id=CASE WHEN marker='ai_job_id' THEN 42 END,
      approve_run_id=CASE WHEN marker='approve_run_id' THEN 43 END
    WHERE id=1;
    IF public.dms_four_recover_intake('intake',9101,9111,'custody',1,1,1,9511) IS NOT NULL
    THEN RAISE EXCEPTION 'Recovered after concurrent %',marker; END IF;
    IF public.dms_agent_queue_finish('intake',9101,9111,'custody',1,1,1,'uploaded',receipt,1) IS NOT FALSE
    THEN RAISE EXCEPTION 'Reattached after concurrent %',marker; END IF;
  END LOOP;
END
$edits$;
ROLLBACK TO before_concurrent_edit;

\echo A superseded source can reconcile the acknowledged operation but cannot start Fill
SAVEPOINT before_source_loss;
UPDATE erp_private.dms_pipeline_cases SET source_available=false,source_unavailable_reason='source_version_replaced' WHERE id=1;
DO $lost$
DECLARE old_operation uuid; receipt jsonb; response jsonb;
BEGIN
  SELECT operation_id,effect_receipt INTO STRICT old_operation,receipt FROM erp_private.dms_pipeline_jobs WHERE id=1;
  response:=public.dms_four_recover_intake('intake',9101,9111,'custody',1,1,1,9511);
  IF response->>'intakeId' IS DISTINCT FROM '1' OR response->>'originalHash' IS DISTINCT FROM repeat('1',64)
  THEN RAISE EXCEPTION 'Could not reconcile original operation after source loss'; END IF;
  FOR i IN 1..2 LOOP
    IF public.dms_agent_queue_finish('intake',9101,9111,'custody',1,1,1,'uploaded',receipt,1) IS NOT TRUE
    THEN RAISE EXCEPTION 'Lost-response replay failed'; END IF;
  END LOOP;
  IF (SELECT count(*) FROM erp_private.dms_pipeline_jobs WHERE case_id=1)<>2
    OR NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE case_id=1 AND operation_id=old_operation
      AND status='completed' AND outcome='uploaded' AND NOT effect_pending)
    OR NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE case_id=1 AND stage_key='ai_fill'
      AND status='blocked' AND outcome='source_unavailable')
    OR NOT EXISTS (SELECT FROM erp_private.dms_r3_custody_receipts WHERE operation_id=old_operation AND intake_id=1)
  THEN RAISE EXCEPTION 'Source loss duplicated work or let Fill proceed'; END IF;
END
$lost$;
ROLLBACK TO before_source_loss;
DO $resume$
DECLARE result jsonb;
BEGIN
  result:=public.dms_four_recover_intake('intake',9101,9111,'custody',1,1,1,9511);
  IF result->>'originalHash' IS DISTINCT FROM repeat('1',64) OR result->>'intakeId' IS DISTINCT FROM '1'
    OR NOT EXISTS(SELECT FROM erp_private.dms_r3_custody_receipts h
      JOIN erp_private.dms_pipeline_jobs j ON (j.id,j.operation_id)=(h.job_id,h.operation_id)
      JOIN erp_private.f07_single_upload_admissions a ON (a.operation_id,a.upload_session_id)=(j.operation_id,h.intake_id)
      WHERE h.intake_id=1 AND h.previous_expiry=now()+interval '14 days')
    OR public.dms_four_recover_intake('intake',9101,9111,'custody',1,3,1,9511) IS NOT NULL
  THEN RAISE EXCEPTION 'Recovery failed or resurrected a discarded original'; END IF;
  UPDATE public.dms_upload_sessions SET discarded_at=now(),status='cancelled',intake_status='discarded' WHERE id=1;
  DELETE FROM storage.objects WHERE name='test/1';
  IF public.dms_four_recover_intake('intake',9101,9111,'custody',1,1,1,9511) IS NOT NULL
  THEN RAISE EXCEPTION 'Explicit discard ignored'; END IF;
END
$resume$;
ROLLBACK;
