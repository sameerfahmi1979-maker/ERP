\set ON_ERROR_STOP on

BEGIN;
SET LOCAL statement_timeout = '10s';
DO $$
BEGIN
  IF current_database() <> 'dms_four_agents_test'
    OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'The four-agent native test fixture is required'; END IF;
END;
$$;

-- Keep these doubles inside the rollback. The test exercises the actual queue
-- control and fence, and detects whether each preexisting F07 RPC is reached.
ALTER TABLE public.permissions ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
ALTER TABLE public.permissions ADD COLUMN is_active boolean NOT NULL DEFAULT true;
ALTER TABLE erp_private.f07_single_upload_admissions ADD COLUMN request jsonb;
CREATE TABLE public.roles (id bigint PRIMARY KEY, is_active boolean NOT NULL);
CREATE TABLE public.user_roles (user_profile_id bigint, role_id bigint, is_active boolean, owner_company_id bigint, branch_id bigint);
CREATE TABLE public.role_permissions (role_id bigint, permission_id bigint);

CREATE FUNCTION public.current_user_profile_id() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p.id FROM public.user_profiles p WHERE p.auth_user_id = auth.uid();
$$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT auth.jwt()->>'session_id' = '94000000-0000-4000-8000-000000000099';
$$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false; $$;
CREATE FUNCTION erp_private.dms_lock_intake_retry_session() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT public.f03_current_session_valid() THEN RAISE EXCEPTION 'Session unavailable' USING ERRCODE = '42501'; END IF;
END;
$$;

CREATE FUNCTION erp_private.f07_admit_single_upload(request jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.dms_upload_sessions (
    id, uploaded_by, owning_company_id, owning_branch_id, sha256_hash, status, temp_storage_path
  ) VALUES (98001, 9511, 9101, 9111, repeat('a',64), 'uploading', 'synthetic.pdf') ON CONFLICT DO NOTHING;
  INSERT INTO erp_private.f07_single_upload_admissions (actor_id, operation_id, upload_session_id, request)
  VALUES (9511, (request->>'operationId')::uuid, 98001, request) ON CONFLICT DO NOTHING;
  RETURN jsonb_build_object('session', jsonb_build_object('id',98001));
END;
$$;
CREATE FUNCTION erp_private.f07_complete_temp_upload(session_id bigint) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.dms_upload_sessions SET status = 'uploaded' WHERE id = session_id;
  RETURN jsonb_build_object('id',session_id,'status','uploaded');
END;
$$;
CREATE FUNCTION erp_private.f07_acknowledge_single_upload(request jsonb, session_id bigint) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM erp_private.f07_complete_temp_upload(session_id);
  UPDATE erp_private.f07_single_upload_admissions SET acknowledged_at = clock_timestamp() WHERE upload_session_id = session_id;
  RETURN jsonb_build_object('operationId',request->'operationId','sessionId',session_id,'acknowledged',true);
END;
$$;

INSERT INTO public.permissions (permission_code,permission_name,module_code,action_code,administrator_scope)
VALUES ('dms.documents.upload','Synthetic upload','dms','upload','branch');
INSERT INTO public.roles VALUES (98001,true);
INSERT INTO public.role_permissions SELECT 98001,id FROM public.permissions WHERE permission_code = 'dms.documents.upload';
INSERT INTO public.user_roles VALUES (9511,98001,true,9101,9111);
INSERT INTO erp_private.dms_pipeline_agent_controls (
  company_id, branch_id, stage_key, worker_id, worker_auth_user_id, enabled, control_version, acknowledged_version, mode
) VALUES (9101,9111,'intake','upload-test','94000000-0000-4000-8000-000000000011',true,1,1,'recommend');
INSERT INTO erp_private.dms_pipeline_cases (company_id, branch_id, source_key, source_version, source_item)
VALUES (9101,9111,'synthetic-upload','draft',jsonb_build_object('name','synthetic.pdf','size',128,'mime','application/pdf')) RETURNING id \gset
INSERT INTO erp_private.dms_pipeline_jobs (
  case_id, company_id, branch_id, stage_key, revision_id, operation_id, status, fence, lease_owner, lease_until,
  control_version, effect_pending, effect_receipt
) VALUES (
  :id,9101,9111,'intake',0,'94000000-0000-4000-8000-000000000088','processing',1,'upload-test',clock_timestamp()+interval '1 minute',1,true,
  jsonb_build_object('originalHash',repeat('a',64),'byteCount',128,'mime','application/pdf')
) RETURNING id AS job_id \gset

CREATE FUNCTION pg_temp.check_upload(condition boolean, description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF condition IS DISTINCT FROM true THEN RAISE EXCEPTION 'Fenced upload assertion failed: %', description; END IF; END;
$$;
CREATE FUNCTION pg_temp.upload_request() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('version',1,'operationId','94000000-0000-4000-8000-000000000088',
    'authUserId',auth.uid(),'context',NULL,'scope',jsonb_build_object('companyId',9101,'branchId',9111),
    'metadata',jsonb_build_object('original_filename','synthetic.pdf','mime_type','application/pdf','file_size_bytes',128,'sha256_hash',repeat('a',64)));
$$;
CREATE FUNCTION pg_temp.reject_upload(mode text, job_id bigint, scope_version bigint, fence bigint, request jsonb, intake bigint, expected text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    PERFORM public.dms_four_upload_native(mode,9101,9111,'upload-test',scope_version,job_id,fence,request,intake);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.check_upload(SQLSTATE = expected, mode || ' returned ' || SQLSTATE || ': ' || SQLERRM);
    RETURN;
  END;
  RAISE EXCEPTION 'Fenced upload unexpectedly allowed: %', mode;
END;
$$;

SELECT pg_temp.check_upload(NOT has_function_privilege('anon',
  'public.dms_four_upload_native(text,bigint,bigint,text,bigint,bigint,bigint,jsonb,bigint)','EXECUTE'), 'anonymous denial');
SELECT pg_temp.check_upload(NOT has_function_privilege('service_role',
  'public.dms_four_upload_native(text,bigint,bigint,text,bigint,bigint,bigint,jsonb,bigint)','EXECUTE'), 'unbound service role denial');
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"94000000-0000-4000-8000-000000000012","role":"authenticated","session_id":"94000000-0000-4000-8000-000000000099"}';
SELECT pg_temp.reject_upload('admit',:job_id,1,1,pg_temp.upload_request(),NULL,'42501');
SET LOCAL request.jwt.claims = '{"sub":"94000000-0000-4000-8000-000000000011","role":"authenticated","session_id":"94000000-0000-4000-8000-000000000001"}';
SELECT pg_temp.reject_upload('admit',:job_id,1,1,pg_temp.upload_request(),NULL,'42501');
SET LOCAL request.jwt.claims = '{"sub":"94000000-0000-4000-8000-000000000011","role":"authenticated","session_id":"94000000-0000-4000-8000-000000000099"}';
SELECT pg_temp.reject_upload('admit',:job_id,1,0,pg_temp.upload_request(),NULL,'PT409');
SELECT pg_temp.reject_upload('admit',:job_id,1,1,pg_temp.upload_request() || '{"operationId":"94000000-0000-4000-8000-000000000001"}',NULL,'PT409');
SELECT pg_temp.reject_upload('admit',:job_id,1,1,jsonb_set(pg_temp.upload_request(),'{metadata,sha256_hash}',to_jsonb(repeat('b',64))),NULL,'PT409');
SELECT pg_temp.reject_upload('admit',:job_id,1,1,jsonb_set(pg_temp.upload_request(),'{metadata,original_filename}','"other.pdf"'),NULL,'PT409');
SELECT pg_temp.reject_upload('admit',:job_id,1,1,jsonb_set(pg_temp.upload_request(),'{scope,branchId}','9112'),NULL,'42501');
SELECT pg_temp.check_upload(public.dms_four_upload_native('admit',9101,9111,'upload-test',1,:job_id,1,pg_temp.upload_request(),NULL)
  #>>'{session,id}' = '98001', 'admission with the exact lease and effect');
SELECT pg_temp.reject_upload('verify',:job_id,1,1,pg_temp.upload_request(),98001,'PT409');

RESET ROLE;
INSERT INTO erp_private.f07_verified_temp_uploads VALUES (98001,9511,gen_random_uuid(),'fixture',clock_timestamp(),repeat('a',64));
UPDATE erp_private.dms_pipeline_agent_controls SET paused = true, control_version = 2 WHERE worker_id = 'upload-test';
SET LOCAL ROLE authenticated;
SELECT pg_temp.reject_upload('verify',:job_id,1,1,pg_temp.upload_request(),98001,'PT409');
SELECT pg_temp.reject_upload('ack',:job_id,1,1,pg_temp.upload_request(),98001,'PT409');
RESET ROLE;
SELECT pg_temp.check_upload((SELECT status FROM public.dms_upload_sessions WHERE id=98001) = 'uploading', 'pause prevented verification publication');
SELECT pg_temp.check_upload((SELECT acknowledged_at FROM erp_private.f07_single_upload_admissions WHERE upload_session_id=98001) IS NULL,
  'pause prevented acknowledgement');
UPDATE erp_private.dms_pipeline_agent_controls SET paused = false, control_version = 3, acknowledged_version = 3 WHERE worker_id = 'upload-test';
UPDATE erp_private.dms_pipeline_jobs SET control_version = 3, fence = 2 WHERE id = :job_id;
SET LOCAL ROLE authenticated;
SELECT pg_temp.reject_upload('ack',:job_id,3,1,pg_temp.upload_request(),98001,'PT409');
SELECT pg_temp.reject_upload('ack',:job_id,3,2,pg_temp.upload_request(),98002,'PT409');
SELECT pg_temp.check_upload(public.dms_four_upload_native('verify',9101,9111,'upload-test',3,:job_id,2,pg_temp.upload_request(),98001)
  ->>'status' = 'uploaded', 'fresh lease may publish verified original');
SELECT pg_temp.check_upload(public.dms_four_upload_native('ack',9101,9111,'upload-test',3,:job_id,2,pg_temp.upload_request(),98001)
  ->>'acknowledged' = 'true', 'fresh lease may acknowledge original');
RESET ROLE;
ROLLBACK;
