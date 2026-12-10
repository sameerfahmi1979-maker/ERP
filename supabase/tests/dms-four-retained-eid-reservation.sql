-- Isolated PostgreSQL branch only, after 20261210131500. Roll back all
-- fixtures. Never call a production RPC, issue an identity or copy data.
-- Replay the installed wrapper and the installed target predicate against
-- temporary relations. The action guard and downstream verdict are doubles.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='30s';
SET LOCAL test.verdict='clear';
SET LOCAL test.session_valid='true';

CREATE TEMP TABLE dms_four_filing_actions AS TABLE erp_private.dms_four_filing_actions WITH NO DATA;
CREATE TEMP TABLE dms_four_eid_comparison_windows (LIKE erp_private.dms_four_eid_comparison_windows INCLUDING ALL);
CREATE TEMP TABLE dms_four_service_bindings AS TABLE erp_private.dms_four_service_bindings WITH NO DATA;
CREATE TEMP TABLE dms_four_service_policies AS TABLE erp_private.dms_four_service_policies WITH NO DATA;
CREATE TEMP TABLE dms_four_filing_enrollments AS TABLE erp_private.dms_four_filing_enrollments WITH NO DATA;
CREATE TEMP TABLE dms_pipeline_agent_runs AS TABLE erp_private.dms_pipeline_agent_runs WITH NO DATA;
CREATE TEMP TABLE dms_four_filing_confirmations AS TABLE erp_private.dms_four_filing_confirmations WITH NO DATA;
CREATE TEMP TABLE ai_approval_plans AS TABLE erp_private.ai_approval_plans WITH NO DATA;
CREATE TEMP TABLE numbering_requests AS TABLE erp_private.numbering_requests WITH NO DATA;
CREATE TEMP TABLE dms_upload_sessions AS TABLE public.dms_upload_sessions WITH NO DATA;
CREATE TEMP TABLE dms_ai_extraction_results AS TABLE public.dms_ai_extraction_results WITH NO DATA;
CREATE TEMP TABLE dms_approve_runs AS TABLE public.dms_approve_runs WITH NO DATA;
CREATE TEMP TABLE global_numbering_generated_references AS TABLE public.global_numbering_generated_references WITH NO DATA;

CREATE FUNCTION pg_temp.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-4000-8000-000000000001'::uuid $$;
CREATE FUNCTION pg_temp.jwt() RETURNS jsonb LANGUAGE sql AS $$
  SELECT '{"role":"authenticated","session_id":"00000000-0000-4000-8000-000000000002"}'::jsonb
$$;
CREATE FUNCTION pg_temp.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT 90001::bigint $$;
CREATE FUNCTION pg_temp.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$
  SELECT current_setting('test.session_valid')::boolean
$$;
CREATE FUNCTION pg_temp.dms_four_filing_action_current(uuid,bigint)
RETURNS pg_temp.dms_four_filing_actions LANGUAGE sql AS $$
  SELECT a.* FROM pg_temp.dms_four_filing_actions a WHERE a.operation_id=$1 AND a.fence=$2
    AND a.state='leased' AND a.lease_until>clock_timestamp()
$$;

DO $clone$
DECLARE
  resolver text;
  predicate text;
  wrapper text;
BEGIN
  IF EXISTS (
    SELECT FROM (VALUES
      ('erp_private.dms_retained_eid_original(bigint,bigint,boolean)'::regprocedure,
       '6931e3378d03c92486ca4d8509283e6cae636be67a2bf638bbf0fb147d5346aa'),
      ('erp_private.dms_four_filing_evidence(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure,
       'bf5f41d627180948a6aa561422224dd8254d5d81ee2ac99ab55aee80ac95cded'),
      ('erp_private.dms_four_reserved_eid_comparison(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure,
       'f453fa8a4f32f6870b93a34462ef06e3c5a8cc8742f676f1cdaa29e1aecaf75d')
    ) expected(proc_id,digest) JOIN pg_proc p ON p.oid=expected.proc_id
    WHERE encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')<>expected.digest OR p.prosecdef
      OR EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) g WHERE g.grantee<>p.proowner)
  ) OR NOT EXISTS (
    SELECT FROM pg_class t WHERE t.oid='erp_private.dms_four_eid_comparison_windows'::regclass
      AND t.relrowsecurity AND NOT EXISTS (SELECT FROM aclexplode(coalesce(t.relacl,acldefault('r',t.relowner))) g
        WHERE g.grantee<>t.relowner)
  ) THEN RAISE EXCEPTION 'Unexpected installed comparison code or access'; END IF;
  SELECT prosrc INTO STRICT resolver FROM pg_proc WHERE oid='erp_private.dms_retained_eid_original(bigint,bigint,boolean)'::regprocedure;
  predicate:=split_part(split_part(resolver,'AND s.discarded_at IS NULL AND ',2),' AND s.mime_type = ',1);
  IF strpos(predicate,'(s.approve_run_id IS NULL OR (')<>1 THEN RAISE EXCEPTION 'Missing target condition'; END IF;
  EXECUTE format($sql$
    CREATE FUNCTION pg_temp.accepts_target(p_target boolean) RETURNS boolean LANGUAGE sql VOLATILE AS $f$
      SELECT EXISTS(SELECT FROM pg_temp.dms_upload_sessions s
        JOIN pg_temp.dms_ai_extraction_results r ON r.id=s.ai_result_id WHERE %s)
    $f$
  $sql$,replace(replace(replace(predicate,'erp_private.','pg_temp.'),'public.','pg_temp.'),'auth.','pg_temp.'));
  wrapper:=pg_get_functiondef('erp_private.dms_four_reserved_eid_comparison(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure);
  EXECUTE replace(replace(replace(wrapper,'erp_private.','pg_temp.'),'public.','pg_temp.'),'auth.','pg_temp.');
END;
$clone$;

CREATE FUNCTION pg_temp.dms_four_eid_company_comparison(bigint,bigint,bigint,bigint,text,bigint)
RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF NOT pg_temp.accepts_target(true) THEN RETURN 'other_eid_exists'; END IF;
  IF EXISTS (SELECT FROM pg_temp.dms_upload_sessions WHERE approve_run_id IS NOT NULL)
    AND (pg_temp.accepts_target(false) OR pg_temp.accepts_target(NULL))
    THEN RAISE EXCEPTION 'Candidate gained access to the reservation'; END IF;
  IF current_setting('test.verdict')='error' THEN RAISE SQLSTATE 'Z9501'; END IF;
  RETURN current_setting('test.verdict');
END;
$$;

DO $exercise$
DECLARE
  a pg_temp.dms_four_filing_actions;
  original text:=repeat('c',64);
  proof text:=repeat('d',64);
  base jsonb:='{"uploadSessionId":90002,"aiResultId":90003,"documentTypeId":90004,"owningCompanyId":90005,"owningBranchId":90006,"links":[],"allowDuplicate":false}';
  request jsonb;
  request_digest text;
  until_time timestamptz:=clock_timestamp()+interval '3 minutes';
  trial record;
  outcome text;
BEGIN
  request:=base||jsonb_build_object('prepared',jsonb_build_object('analysis_result_id',90003,
    'content_sha256',original,'source',jsonb_build_object('id',90002,'sha256_hash',original)));
  request_digest:=encode(sha256(convert_to(request::text,'UTF8')),'hex');
  INSERT INTO pg_temp.dms_four_filing_actions
    (operation_id,fence,actor_auth_user_id,actor_id,intake_id,result_id,type_id,company_id,branch_id,case_id,
     enrollment_id,worker_id,original_hash,state,lease_until,run_id,run_token,input_hash)
  VALUES (gen_random_uuid(),7,pg_temp.uid(),90001,90002,90003,90004,90005,90006,90007,90008,'test-worker',
    original,'leased',until_time,gen_random_uuid(),gen_random_uuid(),encode(sha256(convert_to(base::text,'UTF8')),'hex'))
  RETURNING * INTO a;
  INSERT INTO pg_temp.dms_upload_sessions
    (id,ai_result_id,owning_company_id,owning_branch_id,sha256_hash,file_size_bytes)
  VALUES (a.intake_id,a.result_id,a.company_id,a.branch_id,original,1024);
  INSERT INTO pg_temp.dms_ai_extraction_results(id,suggested_document_type_id) VALUES (a.result_id,a.type_id);
  INSERT INTO pg_temp.dms_four_service_bindings(enrollment_id,case_id,policy_revision,evidence_digest)
    VALUES (a.enrollment_id,a.case_id,90009,repeat('e',64));
  INSERT INTO pg_temp.dms_four_service_policies
    (revision,worker_uid,worker_actor,worker_id,company_id,branch_id,type_id,starts_at,expires_at)
    VALUES (90009,a.actor_auth_user_id,a.actor_id,a.worker_id,a.company_id,a.branch_id,a.type_id,now(),until_time);
  INSERT INTO pg_temp.dms_four_filing_enrollments
    (id,release_digest,enabled,subject_link_mode,intake_id,result_id,original_hash,expires_at)
    VALUES (a.enrollment_id,repeat('e',64),true,'deferred',a.intake_id,a.result_id,original,until_time);
  INSERT INTO pg_temp.dms_pipeline_agent_runs(id,lease_token,trigger_kind,stage_key,status,lease_until)
    VALUES (a.run_id,a.run_token,'scheduled','review','running',until_time);
  IF pg_temp.dms_four_reserved_eid_comparison(a,base,proof) IS DISTINCT FROM 'clear'
    THEN RAISE EXCEPTION 'Initial comparison changed'; END IF;

  INSERT INTO pg_temp.dms_four_filing_confirmations(operation_id,request_hash,review_fingerprint)
    VALUES (a.operation_id,a.input_hash,proof);
  INSERT INTO pg_temp.ai_approval_plans
    (operation_id,actor_id,upload_session_id,approve_run_id,reference_id,document_no,request_json,request_hash)
    VALUES (a.operation_id,a.actor_id,a.intake_id,90010,90011,'FIXTURE',request,request_digest);
  INSERT INTO pg_temp.dms_approve_runs(id,started_by,upload_session_id,ai_result_id,run_key,status,stage)
    VALUES (90010,a.actor_id,a.intake_id,a.result_id,'f06-ai:'||a.actor_id||':'||a.operation_id,
      'started','f06_reference_reserved');
  INSERT INTO pg_temp.numbering_requests(operation_id,actor_id,reference_id) VALUES (a.operation_id,a.actor_id,90011);
  INSERT INTO pg_temp.global_numbering_generated_references
    (id,generated_by,generated_reference_number,generation_status,generation_reason,target_table_name)
    VALUES (90011,a.actor_id,'FIXTURE','reserved','F06 AI approval '||request_digest,'dms_documents');
  UPDATE pg_temp.dms_upload_sessions SET approve_run_id=90010,approve_status='processing';

  PERFORM set_config('test.approve_run_id','90010',true);
  IF pg_temp.accepts_target(true) THEN RAISE EXCEPTION 'Unscoped observation accepted'; END IF;
  IF pg_temp.dms_four_reserved_eid_comparison(a,base,proof) IS DISTINCT FROM 'clear'
    OR pg_temp.dms_four_reserved_eid_comparison(a,request,proof) IS DISTINCT FROM 'clear'
    OR pg_temp.dms_four_reserved_eid_comparison(a,request,proof) IS DISTINCT FROM 'clear'
    THEN RAISE EXCEPTION 'Exact replay failed'; END IF;
  IF pg_temp.accepts_target(true) OR EXISTS (SELECT FROM pg_temp.dms_four_eid_comparison_windows)
    THEN RAISE EXCEPTION 'Successful comparison leaked authority'; END IF;
  IF pg_temp.dms_four_reserved_eid_comparison(a,request,repeat('f',64))='clear'
    OR pg_temp.dms_four_reserved_eid_comparison(a,request||'{"allowDuplicate":true}',proof)='clear'
    OR pg_temp.dms_four_reserved_eid_comparison(a,jsonb_set(request,'{prepared,source,id}','0'),proof)='clear'
    THEN RAISE EXCEPTION 'Changed request or fingerprint accepted'; END IF;

  FOR trial IN SELECT * FROM (VALUES
    ('stale fence', 'UPDATE pg_temp.dms_four_filing_actions SET fence=8'),
    ('expired lease', 'UPDATE pg_temp.dms_four_filing_actions SET lease_until=now()'),
    ('manual trigger', 'UPDATE pg_temp.dms_pipeline_agent_runs SET trigger_kind=''manual'''),
    ('lost binding', 'DELETE FROM pg_temp.dms_four_service_bindings'),
    ('revocation', 'UPDATE pg_temp.dms_four_service_policies SET revoked_at=now()'),
    ('expired policy', 'UPDATE pg_temp.dms_four_service_policies SET expires_at=now()'),
    ('wrong branch', 'UPDATE pg_temp.dms_upload_sessions SET owning_branch_id=0'),
    ('changed original', 'UPDATE pg_temp.dms_upload_sessions SET sha256_hash=repeat(''b'',64)'),
    ('other run', 'UPDATE pg_temp.dms_upload_sessions SET approve_run_id=0'),
    ('not processing', 'UPDATE pg_temp.dms_upload_sessions SET approve_status=NULL'),
    ('closed run', 'UPDATE pg_temp.dms_approve_runs SET completed_at=now()'),
    ('other result', 'UPDATE pg_temp.dms_approve_runs SET ai_result_id=0'),
    ('different actor', 'UPDATE pg_temp.ai_approval_plans SET actor_id=0'),
    ('different operation', 'UPDATE pg_temp.ai_approval_plans SET operation_id=gen_random_uuid()'),
    ('different request', 'UPDATE pg_temp.ai_approval_plans SET request_hash=repeat(''0'',64)'),
    ('completed plan', 'UPDATE pg_temp.ai_approval_plans SET result=''{}''::jsonb'),
    ('missing confirmation', 'DELETE FROM pg_temp.dms_four_filing_confirmations'),
    ('missing allocation', 'DELETE FROM pg_temp.numbering_requests'),
    ('already consumed', 'UPDATE pg_temp.global_numbering_generated_references SET target_record_id=90012'),
    ('session revoked', 'SET LOCAL test.session_valid=''false''')
  ) cases(label,cmd) LOOP
    BEGIN
      EXECUTE trial.cmd;
      IF pg_temp.dms_four_reserved_eid_comparison(a,request,proof)='clear'
        OR EXISTS (SELECT FROM pg_temp.dms_four_eid_comparison_windows)
        THEN RAISE EXCEPTION 'Unsafe admission for %',trial.label; END IF;
      RAISE SQLSTATE 'Z9502'; -- revert just this synthetic perturbation
    EXCEPTION WHEN SQLSTATE 'Z9502' THEN NULL;
    END;
  END LOOP;
  FOREACH outcome IN ARRAY ARRAY['exact_duplicate','other_eid_exists'] LOOP
    PERFORM set_config('test.verdict',outcome,true);
    IF pg_temp.dms_four_reserved_eid_comparison(a,request,proof) IS DISTINCT FROM outcome
      THEN RAISE EXCEPTION 'Downstream hold was lost'; END IF;
  END LOOP;
  PERFORM set_config('test.verdict','error',true);
  BEGIN
    PERFORM pg_temp.dms_four_reserved_eid_comparison(a,request,proof);
    RAISE EXCEPTION 'Downstream error was lost';
  EXCEPTION WHEN SQLSTATE 'Z9501' THEN NULL;
  END;
  IF pg_temp.accepts_target(true) OR EXISTS (SELECT FROM pg_temp.dms_four_eid_comparison_windows)
    THEN RAISE EXCEPTION 'Failed comparison leaked authority'; END IF;
  PERFORM set_config('test.verdict','clear',true);
  UPDATE pg_temp.dms_four_filing_actions SET fence=8 RETURNING * INTO a;
  IF pg_temp.dms_four_reserved_eid_comparison(a,request,proof) IS DISTINCT FROM 'clear'
    THEN RAISE EXCEPTION 'Re-leased exact operation failed'; END IF;
END;
$exercise$;
SELECT true AS retained_reservation_contract_passed;
ROLLBACK;
