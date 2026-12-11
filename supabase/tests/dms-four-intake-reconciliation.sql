\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'dms_four_agents_test' OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'Fresh synthetic four-worker database required'; END IF;
END $$;
\echo Checking renamed Graph documents and stale attempt fencing
CREATE FUNCTION pg_temp.verify(ok boolean, message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Intake assertion: %', message; END IF; END $$;
INSERT INTO erp_private.dms_pipeline_agent_controls
(company_id, branch_id, stage_key, worker_id, worker_auth_user_id, enabled, mode, control_version, acknowledged_version, batch_limit)
VALUES (9101,9111,'intake','fixture-intake','94000000-0000-4000-8000-000000000011',true,'recommend',1,1,2),
       (9101,9111,'ai_fill','fixture-fill','94000000-0000-4000-8000-000000000012',true,'recommend',1,1,2);
INSERT INTO erp_private.dms_pipeline_agent_runs
(id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
VALUES ('11000000-0000-4000-8000-000000000001',9101,9111,'intake','scheduled','running',1,now(),
        '11000000-0000-4000-8000-000000000002',now()+interval '2 minutes'),
       ('12000000-0000-4000-8000-000000000001',9101,9111,'ai_fill','scheduled','running',1,now(),
        '12000000-0000-4000-8000-000000000002',now()+interval '2 minutes');
CREATE FUNCTION pg_temp.discover(n bigint, v text, e text, filename text, kind text) RETURNS jsonb LANGUAGE sql AS $$
SELECT public.dms_agent_queue_discovery(9101,9111,'fixture-intake',1,'fixture-tree',n,
  '{"mode":"delta","folders":[],"deltaCursor":"fixture-cursor"}'::jsonb,
  jsonb_build_array(jsonb_build_object('id','graph-item','version',v,'etag',e,'name',filename,
    'kind',kind,'size',52428800,'mime','application/pdf','ancestors',jsonb_build_array('folder','root'))),
  '11000000-0000-4000-8000-000000000001','11000000-0000-4000-8000-000000000002');
$$;
SELECT pg_temp.verify(pg_temp.discover(0,'c:a','e1','temp.txt','unsupported')->>'inserted'='1','initial version');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS original \gset
SELECT pg_temp.verify(public.dms_agent_queue_finish('intake',9101,9111,'fixture-intake',1,
  (:'original'::jsonb->>'jobId')::bigint,1,'held','{"reason":"source_file_unsupported"}'),'unsupported held');
SELECT pg_temp.verify(pg_temp.discover(1,'c:a','e2','ok.pdf','file')->>'inserted'='0','rename reuses version');
SELECT pg_temp.verify(pg_temp.discover(1,'c:a','e2','ok.pdf','file')->>'checkpointVersion'='2','lost commit replay');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS renamed \gset
SELECT pg_temp.verify(:'renamed'::jsonb->>'operationId'=:'original'::jsonb->>'operationId'
  AND :'renamed'::jsonb#>>'{sourceItem,name}'='ok.pdf','rename reclaims exact original job');
SELECT pg_temp.verify(pg_temp.discover(2,'c:a','e3','again.pdf','file')->>'inserted'='0','same-version move');
SELECT pg_temp.verify(NOT public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,
  (:'renamed'::jsonb->>'jobId')::bigint,(:'renamed'::jsonb->>'fence')::bigint),'stale metadata lease');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS active \gset
SELECT pg_temp.verify(public.dms_agent_queue_begin_effect('intake',9101,9111,'fixture-intake',1,
  (:'active'::jsonb->>'jobId')::bigint,(:'active'::jsonb->>'fence')::bigint,
  jsonb_build_object('originalHash',repeat('a',64),'byteCount',52428800,'mime','application/pdf')),'reserve original');
SELECT pg_temp.verify(pg_temp.discover(3,'c:a','e4','latest.pdf','file')->>'inserted'='0','rename after reservation');
SELECT pg_temp.verify((SELECT j.effect_pending AND c.source_item->>'name'='again.pdf' FROM erp_private.dms_pipeline_jobs j
 JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id WHERE c.source_version='c:a'),'uncertain operation retained');
SELECT pg_temp.verify(pg_temp.discover(4,'c:b','e5','latest.pdf','file')->>'inserted'='1','changed content separate');
SELECT pg_temp.verify((SELECT count(*)=2 AND count(*) FILTER (WHERE source_available)=1
  FROM erp_private.dms_pipeline_cases WHERE source_binding='fixture-tree'),'one active version');

\echo Checking retained originals, actor scope, exact storage, approval evidence, bounded cursor and replay
-- Only omitted F03/F07 dependencies are replaced in this isolated transaction.
ALTER TABLE public.permissions ADD id bigint GENERATED ALWAYS AS IDENTITY UNIQUE, ADD is_active boolean DEFAULT true;
ALTER TABLE public.dms_upload_sessions ADD approve_run_id bigint, ADD discarded_at timestamptz, ADD batch_draft_operation_id uuid;
CREATE TABLE public.roles (id bigint PRIMARY KEY, is_active boolean);
CREATE TABLE public.user_roles (user_profile_id bigint, role_id bigint, is_active boolean, owner_company_id bigint, branch_id bigint);
CREATE TABLE public.role_permissions (role_id bigint,permission_id bigint);
INSERT INTO public.roles VALUES (1,true);
INSERT INTO public.user_roles VALUES (9512,1,true,9101,9111);
INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code)
SELECT code,code,'dms','view' FROM unnest(ARRAY['dms.documents.preview','dms.documents.upload','dms.documents.review_ai']) code;
INSERT INTO public.role_permissions SELECT 1,id FROM public.permissions WHERE permission_code LIKE 'dms.documents.%';
INSERT INTO erp_private.dms_four_test_principals VALUES ('94000000-0000-4000-8000-000000000012',true);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER AS $$
 SELECT id FROM public.user_profiles WHERE auth_user_id=auth.uid();
$$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT auth.jwt()->>'session_id'='fixture';
$$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.dms_lock_intake_retry_session() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
CREATE FUNCTION erp_private.f07_lock_intake_review_authority(bigint) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
CREATE FUNCTION erp_private.f07_upload_subject_allowed(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT $1<>7 $$;
CREATE FUNCTION erp_private.f07_intake_source(bigint) RETURNS jsonb LANGUAGE sql AS $$
 SELECT erp_private.f07_intake_source_row(s) FROM public.dms_upload_sessions s WHERE s.id=$1;
$$;
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,uploaded_by,temp_storage_path,file_size_bytes)
SELECT n, CASE WHEN n=6 THEN 9102 ELSE 9101 END, CASE WHEN n=6 THEN 9121 WHEN n=5 THEN 9112 ELSE 9111 END,
  repeat(n::text,64),9511,'fixture/'||n, CASE WHEN n=1 THEN 52428801 WHEN n=2 THEN 52428800 ELSE 128 END
FROM generate_series(1,8) n;
INSERT INTO storage.objects(bucket_id,name,version,metadata)
SELECT 'dms-temp',temp_storage_path,'v1',jsonb_build_object('size',file_size_bytes,'mimetype',mime_type)
  FROM public.dms_upload_sessions;
INSERT INTO erp_private.f07_single_upload_admissions SELECT 9511,gen_random_uuid(),id,now() FROM public.dms_upload_sessions;
INSERT INTO erp_private.f07_verified_temp_uploads
SELECT s.id,9511,o.id,CASE WHEN s.id=3 THEN 'stale' ELSE o.version END,o.updated_at,s.sha256_hash
 FROM public.dms_upload_sessions s JOIN storage.objects o ON o.name=s.temp_storage_path;
CREATE TABLE public.dms_ai_extraction_jobs(id bigint PRIMARY KEY, upload_session_id bigint, status text);
-- Session 8 has lost its job pointer; absence of that pointer cannot authorize redispatch.
INSERT INTO public.dms_ai_extraction_jobs VALUES (888,8,'processing'),(402,4,'complete');
INSERT INTO public.dms_ai_extraction_results(id,job_id,upload_session_id,suggested_document_type_id)
 VALUES (401,402,4,9711);
UPDATE public.dms_upload_sessions SET ai_job_id=402,ai_result_id=401,intake_status='review_pending' WHERE id=4;
INSERT INTO erp_private.f07_intake_sources
 SELECT s.id,s.sha256_hash,erp_private.f07_intake_source_row(s),o.id,o.version,o.updated_at
 FROM public.dms_upload_sessions s JOIN storage.objects o ON o.name=s.temp_storage_path WHERE s.id=4;
INSERT INTO erp_private.f07_intake_analyses
 SELECT r.id,4,r.job_id,erp_private.f07_intake_analysis_digest(r),s.sha256,s.object_id,s.object_version,s.object_updated_at,9512,now()
 FROM public.dms_ai_extraction_results r JOIN erp_private.f07_intake_sources s ON s.upload_session_id=r.upload_session_id;
INSERT INTO erp_private.dms_intake_publication_receipts VALUES (401,4,402,9512,now());
CREATE FUNCTION pg_temp.page(n integer) RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.dms_four_reconcile_retained(9101,9111,'fixture-fill',1,
   ('12000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,'12000000-0000-4000-8000-000000000002');
$$;
SELECT pg_temp.verify(NOT has_function_privilege('anon','public.dms_four_reconcile_retained(bigint,bigint,text,bigint,uuid,uuid)','EXECUTE'),'denied anon');
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims='{"sub":"94000000-0000-4000-8000-000000000012","role":"authenticated","session_id":"fixture"}';
SELECT pg_temp.verify(pg_temp.page(9) IS NULL,'wrong lease');
SELECT pg_temp.verify(pg_temp.page(1)='{"examined":2,"queued":1,"held":1}'::jsonb,'bounded first page');
SELECT pg_temp.verify(pg_temp.page(1)='{"examined":2,"queued":1,"held":1}'::jsonb,'retry same run');
RESET ROLE;
UPDATE erp_private.dms_pipeline_agent_runs SET id='12000000-0000-4000-8000-000000000003' WHERE stage_key='ai_fill';
SET LOCAL ROLE authenticated;
SELECT pg_temp.verify(pg_temp.page(3)='{"examined":2,"queued":1,"held":1}'::jsonb,'stale object held, confirmed review reused');
RESET ROLE;
UPDATE erp_private.dms_pipeline_agent_runs SET id='12000000-0000-4000-8000-000000000004' WHERE stage_key='ai_fill';
SET LOCAL ROLE authenticated;
SELECT pg_temp.verify(pg_temp.page(4)='{"examined":1,"queued":0,"held":1}'::jsonb,'unresolved dispatch held, wrong branch and subject ignored');
RESET ROLE;
SELECT pg_temp.verify((SELECT array_agg(j.stage_key ORDER BY j.stage_key)=ARRAY['ai_fill','lifecycle','review']
 FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id WHERE c.intake_id IN (2,4)),'one native handoff per stage');
SELECT pg_temp.verify((SELECT count(*)=2 AND bool_and(NOT profile_managed) FROM erp_private.dms_pipeline_cases
 WHERE intake_id IS NOT NULL),'no authority expansion or upload');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='ai_fill';
SELECT pg_temp.verify(pg_temp.page(4) IS NULL,'pause invalidates existing receipt');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE stage_key='ai_fill';
UPDATE public.user_roles SET branch_id=9112;
DO $$ BEGIN
  PERFORM pg_temp.page(4); RAISE EXCEPTION 'role drift accepted';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
SET LOCAL request.jwt.claims='{"sub":"94000000-0000-4000-8000-000000000012","role":"authenticated","session_id":"expired"}';
DO $$ BEGIN
  PERFORM pg_temp.page(4); RAISE EXCEPTION 'expired session accepted';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
ROLLBACK;
