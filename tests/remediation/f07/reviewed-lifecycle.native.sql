BEGIN;
DO $$ BEGIN
 IF current_user <> 'qa_owner' OR current_database() <> 'qa_dms_r12_lifecycle'
  OR inet_server_addr() IS NOT NULL THEN RAISE EXCEPTION 'Standalone QA database required'; END IF;
END $$;
-- Exercise the exact migration in a fresh standalone synthetic database.
INSERT INTO public.dms_document_types VALUES(4,true);
INSERT INTO public.dms_documents(id,document_no,title,current_version_id,expiry_date)
 SELECT n,'Q-'||n,'Same display name',n*10,current_date+CASE WHEN n=1 THEN 30 ELSE 400 END FROM generate_series(1,8) n;
INSERT INTO public.dms_document_versions SELECT id*10,id,2,true,NULL FROM public.dms_documents;
INSERT INTO public.dms_document_versions VALUES(19,2,1,false,NULL);
INSERT INTO public.dms_document_files(id,document_id,version_id,file_role,file_size_bytes,sha256_hash,integrity_status)
 SELECT id,id,id*10,'original',100,repeat(id::text,64),'verified' FROM public.dms_documents;
INSERT INTO public.dms_document_links SELECT id,id,'employee',77,NULL FROM public.dms_documents;
UPDATE public.dms_document_files SET sha256_hash=repeat('1',64) WHERE document_id=3;
UPDATE public.dms_document_links SET entity_id=78 WHERE document_id=4;
UPDATE public.dms_documents SET owning_branch_id=2 WHERE id=5;
UPDATE public.dms_documents SET owning_company_id=2 WHERE id=6;
UPDATE public.dms_documents SET expiry_date=current_date+5 WHERE id=7;
UPDATE public.dms_document_files SET integrity_status='failed' WHERE document_id=8;
INSERT INTO public.dms_renewal_requests(id,document_id) VALUES(101,1);
INSERT INTO public.dms_expiry_reminders(document_id,reminder_days_before,reminder_date,status)
 VALUES(1,7,current_date+23,'pending'),(2,7,current_date+3,'pending');
DO $test$
DECLARE page jsonb; digest text; result jsonb; rev timestamptz; changed timestamptz;
BEGIN
 IF has_function_privilege('authenticated','public.f07_complete_document_renewal(bigint,bigint,bigint,date,text)','execute')
 OR has_function_privilege('authenticated','erp_private.f07_complete_renewal(bigint,bigint,bigint,date,text)','execute')
 OR has_function_privilege('authenticated','erp_private.f07_commit_reviewed_renewal(bigint,bigint,bigint,bigint,bigint,date,text,text,boolean)','execute')
 OR NOT has_function_privilege('authenticated','public.f07_complete_reviewed_renewal(bigint,bigint,bigint,bigint,bigint,date,text,text)','execute')
 THEN RAISE EXCEPTION 'renewal grants'; END IF;
 page:=public.fa08_renewal_replacement_page(101);
 IF jsonb_array_length(page->'rows')<>1 OR page#>>'{rows,0,id}' IS DISTINCT FROM '2'
 OR page#>>'{rows,0,current_version_id}' IS DISTINCT FROM '20' OR page#>>'{rows,0,original_version_id}' IS DISTINCT FROM '10'
 THEN RAISE EXCEPTION 'picker scope, integrity, duplicate, validity or subject check %',page; END IF;
 digest:=page#>>'{rows,0,review_digest}';
 BEGIN
  UPDATE public.dms_document_types SET requires_approval=true WHERE id=4;
  UPDATE public.dms_documents SET approval_status=NULL WHERE id=2;
  IF public.fa08_renewal_replacement_page(101)->'rows'<>'[]'::jsonb THEN RAISE EXCEPTION 'missing formal approval'; END IF;
  RAISE SQLSTATE 'P0002';
 EXCEPTION WHEN no_data_found THEN NULL; END;
 BEGIN PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,NULL,current_date+400,NULL,digest);
  RAISE EXCEPTION 'missing version'; EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;
 BEGIN PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,19,current_date+400,NULL,digest);
  RAISE EXCEPTION 'historical version'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+399,NULL,digest);
  RAISE EXCEPTION 'wrong expiry'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN UPDATE public.dms_document_files SET sha256_hash=repeat('a',64) WHERE document_id=2;
  PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest);
  RAISE EXCEPTION 'same version altered replacement'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN UPDATE public.dms_documents SET updated_at=updated_at+interval '1 microsecond' WHERE id=1;
  PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest);
  RAISE EXCEPTION 'changed predecessor revision'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN UPDATE public.dms_renewal_requests SET workspace_revision=2 WHERE id=101;
  PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest);
  RAISE EXCEPTION 'changed request revision'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN PERFORM set_config('qa.revoked','yes',true);
  PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest);
  RAISE EXCEPTION 'revoked session'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 IF (SELECT status FROM public.dms_documents WHERE id=1)<>'active' OR
   (SELECT status FROM public.dms_expiry_reminders WHERE document_id=1)<>'pending' OR EXISTS(SELECT 1 FROM erp_private.f07_renewal_receipts)
 THEN RAISE EXCEPTION 'stale completion changed predecessor'; END IF;
 -- Mobile evidence is captured on submission. A changed same-version file invalidates fulfilment.
 BEGIN
  INSERT INTO erp_private.mobile_dms_renewal_context(request_id,source_version,submitted_doc,submitted_version,evidence_submitter,submitted_hash)
   VALUES(101,10,2,20,2,'synthetic');
  UPDATE public.dms_document_files SET sha256_hash=repeat('a',64) WHERE document_id=1;
  PERFORM public.f07_complete_document_renewal(101,2,20,current_date+400,NULL);
  RAISE EXCEPTION 'mobile stale source'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 result:=public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest);
 IF result->>'status' IS DISTINCT FROM 'renewed' OR
   (public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest)->>'replayed') IS DISTINCT FROM 'true'
   OR (SELECT count(*) FROM erp_private.f07_renewal_receipts)<>1 OR (SELECT count(*) FROM public.dms_document_events)<>1
   OR EXISTS(SELECT 1 FROM public.dms_expiry_reminders WHERE status='pending' AND (document_id<>2 OR expiry_cycle_date<>current_date+400))
   OR (SELECT count(*) FROM public.dms_expiry_reminders WHERE status='pending')<>6
 THEN RAISE EXCEPTION 'renewal replay or schedule'; END IF;
 BEGIN PERFORM set_config('qa.actor','2',true);
  PERFORM public.f07_complete_reviewed_renewal(101,1,10,2,20,current_date+400,NULL,digest);
  RAISE EXCEPTION 'another officer replayed receipt'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('qa.actor','1',true);
 SELECT updated_at INTO rev FROM public.dms_documents WHERE id=1;
 BEGIN PERFORM public.f07_archive_document(1,false,rev); RAISE EXCEPTION 'superseded restore'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 SELECT updated_at INTO rev FROM public.dms_documents WHERE id=3;
 BEGIN PERFORM public.f07_archive_document(3,true,rev-interval '1 microsecond'); RAISE EXCEPTION 'stale archive'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.f07_archive_document(3,true,rev);
 IF public.f07_archive_document(3,true,rev)->>'replayed' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'archive replay'; END IF;
 BEGIN PERFORM set_config('qa.actor','2',true); PERFORM public.f07_archive_document(3,true,rev); RAISE EXCEPTION 'wrong officer'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 SELECT updated_at INTO changed FROM public.dms_documents WHERE id=3;
 BEGIN PERFORM public.f07_archive_document(3,false,rev); RAISE EXCEPTION 'stale restore'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.f07_archive_document(3,false,changed);
 IF (SELECT status FROM public.dms_documents WHERE id=3)<>'active' OR (SELECT count(*) FROM public.dms_document_files)<>8
 THEN RAISE EXCEPTION 'archive changed protected data'; END IF;
 RAISE NOTICE 'PASS reviewed renewal and archive';
END $test$;
COMMIT;
