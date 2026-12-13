\set ON_ERROR_STOP on
-- Run after the R3 exact-alias fixture and the machine intake formats migration.
BEGIN;
DO $$
BEGIN
  IF current_database()<>'dms_four_agents_test' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
    OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'Disposable loopback four-worker fixture required'; END IF;
END $$;
CREATE FUNCTION pg_temp.verify(ok boolean,msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Format assertion: %',msg; END IF; END $$;
CREATE FUNCTION pg_temp.h(text) RETURNS text LANGUAGE sql AS $$
 SELECT encode(sha256(convert_to($1,'UTF8')),'hex')
$$;
CREATE TEMP TABLE formats(id bigint PRIMARY KEY, ext text, mime text, allowed boolean);
INSERT INTO formats VALUES
 (101,'pdf','application/pdf',true),(102,'jpg','image/jpeg',true),(103,'png','image/png',true),
 (104,'docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',true),
 (105,'xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',true),
 (106,'pptx','application/vnd.openxmlformats-officedocument.presentationml.presentation',true),
 (107,'txt','text/plain',true),(108,'md','text/markdown',true),
 (109,'docm','application/vnd.ms-word.document.macroEnabled.12',false),
 (110,'html','text/html',false),(111,'zip','application/zip',false),
 (112,'ini','text/plain; charset=utf-8',false);

-- Use a fresh branch. Only non-queue dependencies of the retained route are simulated.
INSERT INTO erp_private.dms_pipeline_agent_controls
 (company_id,branch_id,stage_key,worker_id,worker_auth_user_id,enabled,paused,mode,control_version,acknowledged_version)
SELECT 9101,9112,stage,'formats-'||stage,
  CASE WHEN stage='intake' THEN '94000000-0000-4000-8000-000000000013'::uuid
       WHEN stage='ai_fill' THEN '94000000-0000-4000-8000-000000000014'::uuid END,
  true,true,'recommend',1,1 FROM unnest(ARRAY['intake','ai_fill','lifecycle','review']) stage;
WITH items AS (SELECT id,pg_temp.h(ext) ih,pg_temp.h('c:1') vh FROM formats)
SELECT erp_private.dms_r3_freeze(9101,9112,'formats',repeat('a',64),repeat('b',64),'1',
 pg_temp.h(string_agg(ih||vh,'' ORDER BY ih COLLATE "C")),jsonb_agg(jsonb_build_object('itemHash',ih,'versionHash',vh)),
 jsonb_agg(ih),jsonb_object_agg(id,pg_temp.h('retained-'||id)),'cohort',now()+interval '1 hour') FROM items;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE branch_id=9112;
INSERT INTO public.user_roles VALUES(9513,10,true,9101,9112),(9514,10,true,9101,9112);
INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code)
 VALUES('dms.documents.review_ai','Review','dms','review');
INSERT INTO public.role_permissions SELECT 10,id FROM public.permissions WHERE permission_code='dms.documents.review_ai';

\echo Verifying exact preflight MIME, source matching, effect reservation, invalid formats and replay
SET LOCAL request.jwt.claims='{"role":"authenticated","session_id":"fixture","sub":"94000000-0000-4000-8000-000000000013"}';
DO $$
DECLARE f record; claim jsonb; job bigint; effect jsonb; reply jsonb;
BEGIN
  FOR f IN SELECT * FROM formats ORDER BY id LOOP
    PERFORM erp_private.dms_pipeline_seed(9101,9112,jsonb_build_array('formats',f.ext)::text,'c:1',
      jsonb_build_object('id',f.ext,'name','fixture.'||f.ext,'version','c:1','etag','e1','kind','file',
        'mime',f.mime,'size',128,'ancestors',jsonb_build_array('root')),'formats');
    claim:=public.dms_agent_queue_claim('intake',9101,9112,'formats-intake',1);
    PERFORM pg_temp.verify(claim#>>'{sourceItem,id}'=f.ext,'claim '||f.ext);
    job:=(claim->>'jobId')::bigint;
    effect:=jsonb_build_object('originalHash',pg_temp.h('source-'||f.ext),'byteCount',128,'mime',f.mime);
    PERFORM pg_temp.verify(public.dms_four_prepare_intake_upload(9101,9112,'formats-intake',1,job,1,
      effect||'{"byteCount":129}'::jsonb) IS NULL,'different source size '||f.ext);
    reply:=public.dms_four_prepare_intake_upload(9101,9112,'formats-intake',1,job,1,effect);
    PERFORM pg_temp.verify(CASE WHEN f.allowed THEN reply->>'status'='authorized' ELSE reply IS NULL END,
      'preflight '||f.ext);
    PERFORM pg_temp.verify(public.dms_four_prepare_intake_upload(9101,9112,'formats-intake',1,job,1,effect)
      IS NULL,'no second reservation '||f.ext);
    IF NOT f.allowed THEN
      PERFORM pg_temp.verify(NOT public.dms_agent_queue_begin_effect('intake',9101,9112,'formats-intake',1,job,1,effect),
        'direct effect refused '||f.ext);
    END IF;
    PERFORM pg_temp.verify((SELECT effect_pending=f.allowed AND effect_receipt IS NOT DISTINCT FROM
      CASE WHEN f.allowed THEN effect END FROM erp_private.dms_pipeline_jobs WHERE id=job),'effect '||f.ext);
    PERFORM pg_temp.verify(public.dms_agent_queue_finish('intake',9101,9112,'formats-intake',1,job,1,'held','{}'),
      'close synthetic job '||f.ext);
  END LOOP;
END $$;

\echo Checking retained originals with matching storage proof, one run and no new admissions
ALTER TABLE public.dms_upload_sessions ADD approve_run_id bigint, ADD batch_draft_operation_id uuid;
CREATE TABLE public.dms_ai_extraction_jobs(id bigint PRIMARY KEY, upload_session_id bigint, status text);
INSERT INTO erp_private.dms_four_test_principals VALUES ('94000000-0000-4000-8000-000000000014',true);
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT auth.jwt()->>'session_id'='fixture'
$$;
CREATE FUNCTION erp_private.f07_lock_intake_review_authority(bigint) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
CREATE FUNCTION erp_private.f07_upload_subject_allowed(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.f07_intake_source(bigint) RETURNS jsonb LANGUAGE sql AS $$
 SELECT erp_private.f07_intake_source_row(s) FROM public.dms_upload_sessions s WHERE s.id=$1
$$;
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,uploaded_by,temp_storage_path,
 original_filename,mime_type)
SELECT id,9101,9112,pg_temp.h('retained-'||id),9513,'formats/'||id,'fixture.'||ext,mime FROM formats;
INSERT INTO storage.objects(bucket_id,name,version,metadata)
SELECT 'dms-temp',temp_storage_path,'v1',jsonb_build_object('size',128,'mimetype',mime_type)
  FROM public.dms_upload_sessions WHERE owning_branch_id=9112;
INSERT INTO erp_private.f07_single_upload_admissions SELECT 9513,gen_random_uuid(),id,now() FROM formats;
INSERT INTO erp_private.f07_verified_temp_uploads
SELECT s.id,9513,o.id,o.version,o.updated_at,s.sha256_hash FROM public.dms_upload_sessions s
 JOIN storage.objects o ON o.name=s.temp_storage_path WHERE s.owning_branch_id=9112;
INSERT INTO erp_private.dms_pipeline_agent_runs
 (id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
VALUES('33000000-0000-4000-8000-000000000001',9101,9112,'ai_fill','scheduled','running',1,now(),
 '33000000-0000-4000-8000-000000000002',now()+interval '2 minutes');
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims='{"role":"authenticated","session_id":"fixture","sub":"94000000-0000-4000-8000-000000000014"}';
SELECT pg_temp.verify(public.dms_four_reconcile_retained(9101,9112,'formats-ai_fill',1,
 '33000000-0000-4000-8000-000000000001','33000000-0000-4000-8000-000000000002')
 ='{"examined":12,"queued":8,"held":4}'::jsonb,'retained manifest and replay') FROM generate_series(1,2);
RESET ROLE;
SELECT pg_temp.verify((SELECT count(*)=8 AND bool_and(f.allowed) FROM erp_private.dms_pipeline_cases c
 JOIN formats f ON f.id=c.intake_id JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id
 WHERE j.stage_key='ai_fill' AND j.branch_id=9112),'only supported originals queued');
ROLLBACK;
