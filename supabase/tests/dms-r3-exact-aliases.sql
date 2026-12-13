\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database()<>'dms_four_agents_test' OR to_regclass('erp_private.dms_four_test_principals') IS NULL
     OR inet_server_addr()<>'127.0.0.1'::inet THEN RAISE EXCEPTION 'Disposable loopback lab only'; END IF;
END $$;

-- Test-only native dependencies. The admission, race, alias and replay paths
-- run the actual migrations. Auth and object metadata are synthetic.
ALTER TABLE public.permissions ADD id bigint GENERATED ALWAYS AS IDENTITY, ADD is_active boolean DEFAULT true;
ALTER TABLE public.dms_upload_sessions ADD discarded_at timestamptz;
CREATE TABLE public.roles(id bigint,is_active boolean);
CREATE TABLE public.user_roles(user_profile_id bigint,role_id bigint,is_active boolean,owner_company_id bigint,branch_id bigint);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint);
CREATE TABLE public.dms_documents(id bigint PRIMARY KEY,current_version_id bigint,owning_company_id bigint,
 owning_branch_id bigint,deleted_at timestamptz,is_archived boolean,superseded_by_document_id bigint,status text,approval_status text);
CREATE TABLE public.dms_document_files(id bigint PRIMARY KEY,document_id bigint,version_id bigint,deleted_at timestamptz,
 file_role text,integrity_status text,sha256_hash text,file_size_bytes bigint,storage_bucket text,storage_path text,mime_type text);
INSERT INTO public.roles VALUES(10,true);
INSERT INTO public.user_roles VALUES(9511,10,true,9101,9111),(9512,10,true,9102,9121);
INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code)
 VALUES('dms.documents.upload','Upload','dms','upload'),('dms.documents.preview','Preview','dms','preview');
INSERT INTO public.role_permissions SELECT 10,id FROM public.permissions WHERE permission_code LIKE 'dms.documents.%';
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$
 SELECT id FROM public.user_profiles WHERE auth_user_id=auth.uid()
$$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
CREATE FUNCTION erp_private.dms_lock_intake_retry_session() RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF auth.jwt()->>'session_id' IS DISTINCT FROM 'fixture' THEN RAISE EXCEPTION 'invalid synthetic session'; END IF;
END $$;
CREATE FUNCTION erp_private.dms_machine_worker_current(bigint,bigint,text,text,text,bigint,uuid)
RETURNS boolean LANGUAGE sql AS $$
 SELECT auth.jwt()->>'role'='authenticated' AND auth.uid()=$7 AND $6=public.current_user_profile_id()
   AND auth.jwt()->>'session_id'='fixture' AND $5='intake' AND $3='source' AND $4='fixture-intake'
   AND (($1,$2,$6)=(9101,9111,9511) OR ($1,$2,$6)=(9102,9121,9512))
$$;
\ir ../migrations/20261204061947_dms_four_intake_preupload_duplicate.sql
\ir ../migrations/20261210083500_dms_lifecycle_exact_match_scope.sql
\ir ../migrations/20261213081200_dms_r3_exact_aliases.sql
CREATE FUNCTION pg_temp.verify(ok boolean,msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Alias assertion: %', msg; END IF; END $$;
CREATE FUNCTION pg_temp.h(text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to($1,'UTF8')),'hex') $$;
INSERT INTO erp_private.dms_pipeline_agent_controls
(company_id,branch_id,stage_key,worker_id,worker_auth_user_id,enabled,paused,mode,control_version,acknowledged_version,max_concurrency)
SELECT co,br,stage,'fixture-'||stage,uid::uuid,true,true,'recommend',1,1,4
FROM unnest(ARRAY['intake','ai_fill','review','lifecycle']) stage CROSS JOIN
(VALUES(9101,9111,'94000000-0000-4000-8000-000000000011'),(9102,9121,'94000000-0000-4000-8000-000000000012')) scopes(co,br,uid);
WITH inventory AS (SELECT pg_temp.h(k) id,pg_temp.h('c:1') ver FROM unnest(ARRAY['one','copy','filed','uncertain']) k)
SELECT erp_private.dms_r3_freeze(co,br,'source',repeat('a',64),repeat('b',64),'1',
 pg_temp.h(string_agg(id||ver,'' ORDER BY id COLLATE "C")),jsonb_agg(jsonb_build_object('itemHash',id,'versionHash',ver)),
 jsonb_agg(id),'{}','cohort',now()+interval '2 hours') FROM inventory
 CROSS JOIN (VALUES(9101,9111),(9102,9121)) scopes(co,br) GROUP BY co,br;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
INSERT INTO erp_private.dms_pipeline_agent_runs
(id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
VALUES('11000000-0000-4000-8000-000000000001',9101,9111,'intake','scheduled','running',1,now(),
       '11000000-0000-4000-8000-000000000002',now()+interval '3 minutes');
CREATE FUNCTION pg_temp.item(id text) RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('id',id,'name',id||'.pdf','version','c:1','kind','file','etag','e1',
 'mime','application/pdf','size',128,'ancestors',jsonb_build_array('root'))
$$;
GRANT authenticated TO dms_four_race;
SELECT dblink_connect(label,format('host=127.0.0.1 port=%s dbname=%s user=dms_four_race password=synthetic-dms-four-native-race application_name=%s',
 inet_server_port(),current_database(),label)) FROM unnest(ARRAY['alias_a','alias_b']) label;
SELECT dblink_exec(label,'SET statement_timeout=''8s''') FROM unnest(ARRAY['alias_a','alias_b']) label;
SELECT dblink_exec(label,'SET ROLE service_role') FROM unnest(ARRAY['alias_a','alias_b']) label;

\echo Checking concurrent discovery of a renamed original and retry of a lost page response
DO $$
DECLARE scan text; first_page jsonb; second_page jsonb; deadline timestamptz:=clock_timestamp()+interval '3 seconds';
BEGIN
  scan:=format($q$SELECT public.dms_agent_queue_discovery(9101,9111,'fixture-intake',1,'source',0,
    '{"mode":"delta","folders":[],"deltaCursor":"fixture-token"}',%L::jsonb,
    '11000000-0000-4000-8000-000000000001','11000000-0000-4000-8000-000000000002')$q$,
    jsonb_build_array(pg_temp.item('one'),pg_temp.item('copy'),pg_temp.item('filed'),pg_temp.item('uncertain')));
  PERFORM dblink_exec('alias_a','BEGIN');
  SELECT v INTO first_page FROM dblink('alias_a',scan) r(v jsonb);
  PERFORM pg_temp.verify(dblink_send_query('alias_b',scan)=1,'second scan launched');
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN EXISTS(SELECT FROM pg_stat_activity a,pg_stat_activity b
      WHERE a.application_name='alias_a' AND b.application_name='alias_b' AND a.pid=ANY(pg_blocking_pids(b.pid)));
    PERFORM pg_temp.verify(clock_timestamp()<deadline,'simultaneous checkpoint lock');
    PERFORM pg_sleep(0.01);
  END LOOP;
  PERFORM dblink_exec('alias_a','COMMIT');
  SELECT v INTO second_page FROM dblink_get_result('alias_b') r(v jsonb);
  PERFORM v FROM dblink_get_result('alias_b') r(v jsonb);
  PERFORM pg_temp.verify(first_page=second_page AND (SELECT count(*)=4 FROM erp_private.dms_pipeline_jobs),
    'concurrent reads reused one checkpoint and operation per version');
END $$;

SELECT erp_private.dms_pipeline_seed(9102,9121,jsonb_build_array('source','copy')::text,'c:1',pg_temp.item('copy'),'source');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) FROM generate_series(1,4);
SELECT public.dms_agent_queue_claim('intake',9102,9121,'fixture-intake',1);
SELECT dblink_exec(label,'SET ROLE authenticated') FROM unnest(ARRAY['alias_a','alias_b']) label;
SELECT dblink_exec(label,$q$SET request.jwt.claims='{"role":"authenticated","session_id":"fixture","sub":"94000000-0000-4000-8000-000000000011"}'$q$)
 FROM unnest(ARRAY['alias_a','alias_b']) label;
CREATE FUNCTION pg_temp.prepare_call(co bigint,item_id text,digest text) RETURNS text LANGUAGE sql AS $$
 SELECT format($q$SELECT public.dms_four_prepare_intake_upload(%L,%L,'fixture-intake',1,%L,1,%L::jsonb)$q$,
    c.company_id,c.branch_id,j.id,jsonb_build_object('originalHash',digest,'byteCount',128,'mime','application/pdf'))
 FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id
 WHERE c.company_id=co AND c.source_item->>'id'=item_id
$$;
\echo Checking the preupload hash lock across physical sessions
SELECT dblink_exec('alias_a','BEGIN');
SELECT pg_temp.verify(v->>'status'='authorized','first hash owner')
 FROM dblink('alias_a',pg_temp.prepare_call(9101,'one',repeat('a',64))) r(v jsonb);
SELECT pg_temp.verify(v->>'status'='retry','overlap refused before storage')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'copy',repeat('a',64))) r(v jsonb);
SELECT dblink_exec('alias_a','COMMIT');
SELECT pg_temp.verify(v->>'status'='retry','pending upload is not a confirmed duplicate')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'copy',repeat('a',64))) r(v jsonb);

-- Only the winning operation gets one synthetic verified storage object.
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,uploaded_by,original_filename,temp_storage_path,sha256_hash)
 VALUES(77,9101,9111,9511,'one.pdf','original',repeat('a',64));
INSERT INTO storage.objects(bucket_id,name,version,metadata)
 VALUES('dms-temp','original','1','{"size":128,"mimetype":"application/pdf"}');
INSERT INTO erp_private.f07_verified_temp_uploads
 SELECT 77,9511,id,version,updated_at,repeat('a',64) FROM storage.objects WHERE name='original';
INSERT INTO erp_private.f07_single_upload_admissions
 SELECT 9511,j.operation_id,77,now() FROM erp_private.dms_pipeline_jobs j WHERE effect_pending;
SELECT pg_temp.verify(public.dms_agent_queue_finish('intake',9101,9111,'fixture-intake',1,j.id,1,'uploaded',
 jsonb_build_object('originalHash',repeat('a',64),'byteCount',128,'mime','application/pdf'),77),'winner acknowledged')
 FROM erp_private.dms_pipeline_jobs j WHERE effect_pending;
\echo Refusing a paused or superseded source before alias creation
UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE company_id=9101 AND stage_key='intake';
SELECT pg_temp.verify(v IS NULL,'no alias while paused')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'copy',repeat('a',64))) r(v jsonb);
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE company_id=9101 AND stage_key='intake';
UPDATE erp_private.dms_pipeline_cases SET source_available=false,source_unavailable_reason='source_version_replaced'
 WHERE company_id=9101 AND source_item->>'id'='copy';
SELECT pg_temp.verify(v IS NULL,'no alias for superseded version')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'copy',repeat('a',64))) r(v jsonb);
SELECT pg_temp.verify(NOT EXISTS (SELECT FROM erp_private.dms_r3_exact_aliases)
 AND (SELECT count(*)=1 FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON j.case_id=c.id
   WHERE c.company_id=9101 AND c.source_item->>'id'='copy' AND j.status='processing' AND NOT j.effect_pending),
 'denied attempts did not complete or initiate upload');
UPDATE erp_private.dms_pipeline_cases SET source_available=true,source_unavailable_reason=NULL
 WHERE company_id=9101 AND source_item->>'id'='copy';
SELECT pg_temp.verify(v->>'status'='duplicate' AND v->>'reason'='intake_exact_existing_intake'
 AND (v-'status'-'reason')='{}'::jsonb,'redacted alias proof')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'copy',repeat('a',64))) r(v jsonb);
SELECT pg_temp.verify(public.dms_agent_queue_finish('intake',9101,9111,'fixture-intake',1,j.id,1,'duplicate',j.receipt),
 'duplicate acknowledgment replay') FROM erp_private.dms_pipeline_jobs j WHERE outcome='duplicate';
SELECT pg_temp.verify((SELECT count(*)=1 FROM erp_private.dms_r3_exact_aliases WHERE canonical_intake=77 AND original_hash=repeat('a',64))
 AND (SELECT count(*)=1 FROM storage.objects) AND (SELECT count(*)=1 FROM erp_private.f07_single_upload_admissions)
 AND (SELECT count(*)=1 FROM erp_private.dms_pipeline_jobs WHERE stage_key='ai_fill')
 AND NOT EXISTS (SELECT FROM erp_private.dms_four_fill_dispatches)
 AND NOT EXISTS (SELECT FROM public.dms_documents),'one alias, one admission, one Fill job, no dispatch or number');
SELECT pg_temp.verify(NOT has_table_privilege('authenticated','erp_private.dms_r3_exact_aliases','SELECT')
 AND NOT has_table_privilege('service_role','erp_private.dms_r3_exact_aliases','UPDATE'),'aliases stay private');

\echo Checking same bytes and source ID in a second authorized company
SELECT dblink_exec('alias_a',$q$SET request.jwt.claims='{"role":"authenticated","session_id":"fixture","sub":"94000000-0000-4000-8000-000000000012"}'$q$);
SELECT pg_temp.verify(v->>'status'='authorized','other company independent admission')
 FROM dblink('alias_a',pg_temp.prepare_call(9102,'copy',repeat('a',64))) r(v jsonb);
SELECT pg_temp.verify(NOT EXISTS (SELECT FROM erp_private.dms_r3_exact_aliases WHERE company_id=9102),
 'no cross-company alias');

\echo Checking active document identity and changed canonical storage
INSERT INTO public.dms_documents VALUES(701,71,9101,9111,NULL,false,NULL,'active','approved');
INSERT INTO public.dms_document_files VALUES(801,701,71,NULL,'original','verified',repeat('b',64),128,'dms-documents','filed','application/pdf');
INSERT INTO storage.objects(bucket_id,name,version,metadata)
 VALUES('dms-documents','filed','v1','{"size":128,"mimetype":"application/pdf"}');
SELECT pg_temp.verify(v->>'status'='duplicate' AND v->>'reason'='intake_exact_branch_document',
 'existing document match')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'filed',repeat('b',64))) r(v jsonb);
SELECT pg_temp.verify((SELECT count(*)=1 FROM erp_private.dms_r3_exact_aliases
 WHERE canonical_document=701 AND canonical_version=71 AND canonical_file=801 AND object_version='v1'),
 'canonical file, document and version');
UPDATE storage.objects SET metadata='{"size":127,"mimetype":"application/pdf"}' WHERE name='filed';
DO $$
BEGIN
 BEGIN
   PERFORM v FROM dblink('alias_b',pg_temp.prepare_call(9101,'uncertain',repeat('b',64))) r(v jsonb);
   RAISE EXCEPTION 'changed proof accepted';
 EXCEPTION WHEN serialization_failure THEN NULL; END;
 PERFORM pg_temp.verify((SELECT count(*)=2 FROM erp_private.dms_r3_exact_aliases)
  AND (SELECT count(*)=1 FROM erp_private.dms_pipeline_jobs WHERE company_id=9101 AND stage_key='intake'
   AND status='processing' AND NOT effect_pending),'failed alias rolled back completion');
END $$;
\echo A superseded canonical document cannot win a new match
UPDATE storage.objects SET metadata='{"size":128,"mimetype":"application/pdf"}' WHERE name='filed';
UPDATE public.dms_documents SET superseded_by_document_id=702 WHERE id=701;
SELECT pg_temp.verify(v->>'status'='authorized','superseded canonical document is ineligible')
 FROM dblink('alias_b',pg_temp.prepare_call(9101,'uncertain',repeat('b',64))) r(v jsonb);
SELECT pg_temp.verify((SELECT count(*)=2 FROM erp_private.dms_r3_exact_aliases)
 AND (SELECT count(*)=1 FROM erp_private.f07_single_upload_admissions)
 AND NOT EXISTS (SELECT FROM erp_private.dms_four_fill_dispatches),'no additional alias, upload or Fill call');
SELECT dblink_disconnect(label) FROM unnest(ARRAY['alias_a','alias_b']) label;
