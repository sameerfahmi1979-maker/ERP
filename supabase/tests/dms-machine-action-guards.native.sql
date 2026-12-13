-- Isolated only. Routing checks exercise the real definitions over temporary
-- rows. The separate native rehearsal must validate the real policy function.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='15s';
DO $check$
DECLARE p regprocedure; role_name text;
BEGIN
  FOREACH p IN ARRAY ARRAY[
    'erp_private.dms_four_filing_action_current(uuid,bigint)'::regprocedure,
    'erp_private.dms_four_filing_capture_completion()'::regprocedure,
    'erp_private.dms_four_filing_guard_document()'::regprocedure,
    'erp_private.dms_four_filing_link_mode(bigint,jsonb)'::regprocedure
  ] LOOP
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF has_function_privilege(role_name,p,'execute') THEN
        RAISE EXCEPTION 'unexpected grant to % for %',role_name,p;
      END IF;
    END LOOP;
  END LOOP;
  IF erp_private.dms_four_filing_link_mode(NULL,'{"links":[]}') IS DISTINCT FROM 'deferred'
     OR erp_private.dms_four_filing_link_mode(NULL,'{}') IS NOT NULL
     OR erp_private.dms_four_filing_link_mode(NULL,'{"links":null}') IS NOT NULL
     OR erp_private.dms_four_filing_link_mode(NULL,'{"links":[{"entityType":"employee","entityId":123}]}') IS NOT NULL
  THEN RAISE EXCEPTION 'standing filing link mismatch'; END IF;
END;
$check$;

CREATE TEMP TABLE test_actions AS TABLE erp_private.dms_four_filing_actions WITH NO DATA;
CREATE TEMP TABLE test_policies(worker_uid uuid,enabled boolean,stage text);
CREATE TEMP TABLE test_machines(auth_user_id uuid,enabled boolean,stage text);
CREATE TEMP TABLE test_enrollments(actor_auth_user_id uuid);
CREATE TEMP TABLE verdict(allowed boolean);
INSERT INTO verdict VALUES(false);
CREATE FUNCTION pg_temp.worker_uid() RETURNS uuid LANGUAGE sql AS
  $$ SELECT '00000000-0000-0000-0000-000000000007'::uuid $$;
CREATE FUNCTION pg_temp.check_action(a erp_private.dms_four_filing_actions, finishing boolean)
RETURNS boolean LANGUAGE sql AS $$
  SELECT allowed AND NOT finishing AND a.standing_revision=14 FROM pg_temp.verdict
$$;
DO $copy$
DECLARE def text;
BEGIN
  def:=pg_get_functiondef('erp_private.dms_four_is_filing_actor()'::regprocedure);
  def:=replace(def,'erp_private.dms_four_is_filing_actor','pg_temp.is_machine');
  def:=replace(def,'erp_private.dms_standing_worker_policies','pg_temp.test_policies');
  def:=replace(def,'erp_private.dms_machine_sessions','pg_temp.test_machines');
  def:=replace(def,'erp_private.dms_four_filing_enrollments','pg_temp.test_enrollments');
  def:=replace(def,'auth.uid()','pg_temp.worker_uid()');
  EXECUTE def;
  def:=pg_get_functiondef('erp_private.dms_four_filing_action_current(uuid,bigint)'::regprocedure);
  def:=replace(def,'erp_private.dms_four_filing_action_current','pg_temp.read_current');
  def:=replace(def,'FROM erp_private.dms_four_filing_actions','FROM pg_temp.test_actions');
  def:=replace(def,'public.current_user_profile_id()','7::bigint');
  def:=replace(def,'auth.uid()','pg_temp.worker_uid()');
  def:=regexp_replace(def,'erp_private[.]dms_four_filing_review_run\([^)]+\)','true','g');
  def:=replace(def,'erp_private.dms_r3_action_allowed','pg_temp.check_action');
  EXECUTE def;
END;
$copy$;
DO $test$
DECLARE op uuid:=gen_random_uuid();
BEGIN
  IF pg_temp.is_machine() IS NOT FALSE THEN RAISE EXCEPTION 'ordinary user classified as worker'; END IF;
  INSERT INTO pg_temp.test_machines VALUES(pg_temp.worker_uid(),false,'review');
  IF pg_temp.is_machine() IS NOT TRUE THEN RAISE EXCEPTION 'disabled reviewer bypassed safeguards'; END IF;
  UPDATE pg_temp.test_machines SET stage='intake';
  INSERT INTO pg_temp.test_policies VALUES(pg_temp.worker_uid(),true,'intake');
  IF pg_temp.is_machine() IS NOT FALSE THEN RAISE EXCEPTION 'intake treated as Review'; END IF;
  INSERT INTO pg_temp.test_policies VALUES(pg_temp.worker_uid(),false,'review');
  IF pg_temp.is_machine() IS NOT TRUE THEN RAISE EXCEPTION 'disabled worker bypassed safeguards'; END IF;
  DELETE FROM pg_temp.test_policies;
  INSERT INTO pg_temp.test_enrollments VALUES(pg_temp.worker_uid());
  IF pg_temp.is_machine() IS NOT TRUE THEN RAISE EXCEPTION 'legacy worker bypassed safeguards'; END IF;
  INSERT INTO pg_temp.test_actions(operation_id,actor_id,actor_auth_user_id,standing_revision,batch_id,state,lease_until,fence)
  VALUES(op,7,pg_temp.worker_uid(),14,gen_random_uuid(),'leased',clock_timestamp()+interval '5 minutes',3);
  IF (pg_temp.read_current(op,3)).operation_id IS NOT NULL THEN RAISE EXCEPTION 'denied policy'; END IF;
  UPDATE pg_temp.verdict SET allowed=NULL;
  IF (pg_temp.read_current(op,3)).operation_id IS NOT NULL THEN RAISE EXCEPTION 'missing verdict'; END IF;
  UPDATE pg_temp.verdict SET allowed=true;
  IF (pg_temp.read_current(op,3)).operation_id IS DISTINCT FROM op THEN RAISE EXCEPTION 'current operation'; END IF;
  IF (pg_temp.read_current(op,2)).operation_id IS NOT NULL THEN RAISE EXCEPTION 'stale fence'; END IF;
  UPDATE pg_temp.test_actions SET actor_id=8;
  IF (pg_temp.read_current(op,3)).operation_id IS NOT NULL THEN RAISE EXCEPTION 'other actor'; END IF;
  UPDATE pg_temp.test_actions SET actor_id=7,lease_until=clock_timestamp()-interval '1 second';
  IF (pg_temp.read_current(op,3)).operation_id IS NOT NULL THEN RAISE EXCEPTION 'expired lease'; END IF;
END;
$test$;
-- The completion trigger must reject revoked policy *after* prepare, enforce
-- blank links and require an attested storage copy before recording a receipt.
CREATE TEMP TABLE test_completed(operation_id uuid,upload_session_id bigint,actor_id bigint,
  request_json jsonb,request_hash text,document_id bigint,document_no text,approve_run_id bigint,
  result jsonb,completed_at timestamptz);
CREATE TEMP TABLE test_links(document_id bigint,entity_type text,entity_id bigint,deleted_at timestamptz);
CREATE TEMP TABLE test_docs(id bigint,document_no text,deleted_at timestamptz,current_version_id bigint,
  owning_company_id bigint,owning_branch_id bigint,document_type_id bigint,created_by bigint,status text);
CREATE TEMP TABLE test_files(id bigint,document_id bigint,version_id bigint,file_role text,deleted_at timestamptz,
  sha256_hash text,file_size_bytes bigint,file_name text,storage_bucket text,storage_path text);
CREATE TEMP TABLE test_copies(actor_id bigint,operation_id uuid,request_hash text,content_sha256 text,
  file_size_bytes bigint,file_name text,object_id uuid,object_version text,object_updated_at timestamptz);
CREATE TEMP TABLE test_storage(id uuid,version text,updated_at timestamptz,bucket_id text,name text);
CREATE FUNCTION pg_temp.check_finish(a erp_private.dms_four_filing_actions, finishing boolean)
RETURNS boolean LANGUAGE sql AS $$
  SELECT allowed AND finishing AND a.standing_revision=14 FROM pg_temp.verdict
$$;
CREATE FUNCTION pg_temp.finish_permit() RETURNS erp_private.dms_four_filing_permits LANGUAGE sql AS $$
  SELECT jsonb_populate_record(NULL::erp_private.dms_four_filing_permits,
    jsonb_build_object('operation_id',operation_id,'phase','finish','subject_link_mode','deferred',
      'fence',3,'request_hash','example')) FROM pg_temp.test_actions
$$;
DO $copy$
DECLARE def text:=pg_get_functiondef('erp_private.dms_four_filing_capture_completion()'::regprocedure);
BEGIN
  def:=replace(def,'erp_private.dms_four_filing_capture_completion','pg_temp.capture_completion');
  def:=replace(def,'erp_private.dms_four_is_filing_actor()','pg_temp.is_machine()');
  def:=replace(def,'erp_private.dms_four_filing_permit()','pg_temp.finish_permit()');
  def:=replace(def,'FROM erp_private.dms_four_filing_actions','FROM pg_temp.test_actions');
  def:=replace(def,'UPDATE erp_private.dms_four_filing_actions','UPDATE pg_temp.test_actions');
  def:=replace(def,'auth.uid()','pg_temp.worker_uid()');
  def:=replace(def,'erp_private.dms_r3_action_allowed','pg_temp.check_finish');
  def:=replace(def,'public.dms_document_links','pg_temp.test_links');
  def:=replace(def,'public.dms_documents','pg_temp.test_docs');
  def:=replace(def,'public.dms_document_files','pg_temp.test_files');
  def:=replace(def,'erp_private.ai_approval_verified_copies','pg_temp.test_copies');
  def:=replace(def,'storage.objects','pg_temp.test_storage');
  EXECUTE def;
END;
$copy$;
CREATE TRIGGER capture AFTER INSERT ON pg_temp.test_completed
  FOR EACH ROW EXECUTE FUNCTION pg_temp.capture_completion();
DO $test$
DECLARE op uuid; object_id uuid:=gen_random_uuid(); outcome jsonb; attempt integer;
BEGIN
  UPDATE pg_temp.test_actions SET lease_until=clock_timestamp()+interval '5 minutes',
    input_hash=encode(sha256(convert_to('{}','UTF8')),'hex'),original_hash=repeat('a',64),
    intake_id=9,company_id=1,branch_id=2,type_id=77 RETURNING operation_id INTO STRICT op;
  INSERT INTO pg_temp.test_docs VALUES(11,'test',NULL,12,1,2,77,7,'active');
  INSERT INTO pg_temp.test_files VALUES(13,11,12,'original',NULL,repeat('a',64),50,'test.pdf','private','test');
  INSERT INTO pg_temp.test_copies VALUES(7,op,'example',repeat('a',64),50,'test.pdf',object_id,'version',now());
  outcome:=jsonb_build_object('operation_id',op,'upload_session_id',9,'approve_run_id',15,
    'documentId',11,'documentNo','test','file_id',13,'completed',true,'replayed',false);
  FOR attempt IN 1..4 LOOP
    IF attempt=1 THEN UPDATE pg_temp.verdict SET allowed=false;
    ELSIF attempt=2 THEN
      UPDATE pg_temp.verdict SET allowed=true;
      INSERT INTO pg_temp.test_links VALUES(11,'employee',88,NULL);
    ELSIF attempt=3 THEN DELETE FROM pg_temp.test_links;
    ELSE INSERT INTO pg_temp.test_storage VALUES(object_id,'version',now(),'private','test');
    END IF;
    BEGIN
      INSERT INTO pg_temp.test_completed VALUES(op,9,7,'{}','example',11,'test',15,outcome,now());
      IF attempt<>4 THEN RAISE EXCEPTION 'invalid action accepted %',attempt; END IF;
    EXCEPTION WHEN SQLSTATE '42501' OR SQLSTATE 'PT409' THEN
      IF attempt=1 AND SQLERRM='Standing authority changed before completion' THEN CONTINUE; END IF;
      IF attempt=2 AND SQLERRM='Filed subject links differ from the exact release mode' THEN CONTINUE; END IF;
      IF attempt=3 AND SQLERRM='Native completed filing proof unavailable' THEN CONTINUE; END IF;
      RAISE;
    END;
  END LOOP;
  IF (SELECT count(*) FROM pg_temp.test_completed)<>1 OR NOT EXISTS
     (SELECT FROM pg_temp.test_actions WHERE state='completed' AND receipt=outcome AND lease_until IS NULL)
  THEN RAISE EXCEPTION 'completion receipt mismatch'; END IF;
END;
$test$;
ROLLBACK;
