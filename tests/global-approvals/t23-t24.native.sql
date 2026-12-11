INSERT INTO erp_private.t11_purchase_lines(company_id,branch_id,supplier_id,item_id,owner_id,reference,line_no,quantity,prepared_by,reason)
 SELECT 10,1,1,1,1,'TEST',n,1,1,'synthetic' FROM generate_series(1,201) n;
UPDATE erp_private.t11_purchase_lines SET approved_at=now(),approved_by=3 WHERE id>101;
INSERT INTO erp_private.t11_purchase_lines(company_id,branch_id,supplier_id,item_id,owner_id,reference,line_no,quantity,prepared_by,reason)
 VALUES (10,1,1,1,1,'OWN',1,1,2,'synthetic'),(10,2,1,1,1,'SIBLING',1,1,1,'synthetic');
SET fixture.actor='2';
DO $$
DECLARE page jsonb; receipt jsonb; op uuid:=gen_random_uuid(); data jsonb:='{"purchase":1,"outcome":"returned","reason":"revise quantity"}';
BEGIN
 page:=public.t11_purchase_review_queue(1,'purchase-approval','',5,25);
 ASSERT (page->>'totalCount')::int=101 AND jsonb_array_length(page->'rows')=1 AND page#>>'{rows,0,id}'='101';
 ASSERT public.t11_purchase_review_queue(1,'purchase-approval','TEST / 1',1,25)#>>'{rows,0,id}'='1';
 ASSERT public.t11_purchase_review_queue(2,'purchase-approval','',1,25) IS NULL;
 ASSERT public.t11_purchase_review_queue(3,'purchase-approval','',1,25) IS NULL;
 BEGIN
   PERFORM public.t11_purchase_review(gen_random_uuid(),1,'review',data||'{"purchase":202}');
   RAISE EXCEPTION 'own review admitted';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN
   PERFORM public.t11_purchase_review(gen_random_uuid(),1,'review',data||'{"outcome":"approved","amount":0,"currency":"AED"}');
   RAISE EXCEPTION 'monetary authority admitted';
 EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;
 receipt:=public.t11_purchase_review(op,1,'review',data);
 ASSERT receipt->>'replayed'='false';
 ASSERT public.t11_purchase_review(op,1,'review',data)->>'replayed'='true';
 BEGIN
   PERFORM public.t11_purchase_command(gen_random_uuid(),1,'approve',data-'outcome');
   RAISE EXCEPTION 'legacy approval reopened a returned line';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.t11_purchase_review(gen_random_uuid(),1,'review',data||'{"purchase":2,"outcome":"rejected"}');
 PERFORM public.t11_purchase_review(gen_random_uuid(),1,'review',data||'{"purchase":3,"outcome":"approved"}');
 ASSERT (SELECT approved_by=2 FROM erp_private.t11_purchase_lines WHERE id=3);
 ASSERT public.t11_purchase_review_queue(1,'purchase-approval','',1,25)->>'totalCount'='98';
 INSERT INTO erp_private.global_approval_policies(policy_id,version,status,company_id,branch_id,definition)
 VALUES('10000000-0000-4000-8000-000000000001',1,'published',10,1,
   '{"policyId":"10000000-0000-4000-8000-000000000001","version":1,"status":"published","companyId":10,"branchId":1,
     "module":"supply","action":"supply.purchase.commit","effectiveFrom":"2026-01-01T00:00:00Z","mode":"single",
     "conditions":{"currency":"AED","maxAmountMinor":10000},"steps":[]}');
 BEGIN
   PERFORM public.t11_purchase_command(gen_random_uuid(),1,'approve','{"purchase":4,"reason":"quantity cannot stand in for value"}');
   RAISE EXCEPTION 'unpriced commitment bypassed the monetary policy';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN ASSERT SQLERRM='missing_material_fact'; END;
 ASSERT (SELECT approved_at IS NULL FROM erp_private.t11_purchase_lines WHERE id=4);
 UPDATE erp_private.global_approval_policies SET status='revoked';
 ASSERT public.t11_purchase_review_queue(1,'purchase-correction','',1,25)->>'totalCount'='0';
 PERFORM set_config('fixture.actor','1',true);
 ASSERT public.t11_purchase_review_queue(1,'purchase-correction','',1,25)->>'totalCount'='1';
 data:='{"previous":1,"reference":"TEST","line":301,"supplier":1,"item":1,"owner":1,"uom":1,"quantity":3,"reason":"correct quantity"}';
 receipt:=public.t11_purchase_review(gen_random_uuid(),1,'correct',data);
 ASSERT (SELECT replacement_id=(receipt->>'id')::bigint FROM erp_private.t11_purchase_corrections WHERE original_id=1);
 ASSERT public.t11_purchase_review_queue(1,'purchase-correction','',1,25)->>'totalCount'='0';
 ASSERT EXISTS(SELECT 1 FROM jsonb_array_elements(public.t11_procurement_workspace(1)->'purchases') x WHERE x->>'id'='1' AND x->>'disposition'='corrected');
 BEGIN
   PERFORM public.t11_purchase_review(gen_random_uuid(),1,'correct',data);
   RAISE EXCEPTION 'duplicate correction admitted';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('fixture.active','false',true);
 ASSERT public.t11_purchase_review_queue(1,'purchase-approval','',1,25) IS NULL;
END $$;

SET fixture.active='true';
SET fixture.actor='1';
INSERT INTO public.party_bank_details(id,party_id,bank_detail_code,created_by,account_number,is_verified)
 VALUES(1,1,'synthetic',4,'original',true);
DO $$
DECLARE op uuid:=gen_random_uuid(); receipt jsonb; rev bigint;
BEGIN
 ASSERT (SELECT created_by=1 AND NOT is_verified FROM public.party_bank_details WHERE id=1);
 BEGIN
   PERFORM erp_private.verify_party_bank_record(gen_random_uuid(),1,1);
   RAISE EXCEPTION 'global administrator maker verified';
 EXCEPTION WHEN SQLSTATE 'PT403' THEN NULL; END;
 PERFORM set_config('fixture.actor','2',true);
 UPDATE public.party_bank_details SET account_number='revised',updated_by=2 WHERE id=1;
 PERFORM set_config('fixture.actor','3',true);
 UPDATE public.party_bank_details SET remarks='nonmaterial',updated_by=3 WHERE id=1;
 PERFORM set_config('fixture.actor','2',true);
 BEGIN
   PERFORM erp_private.verify_party_bank_record(gen_random_uuid(),1,3);
   RAISE EXCEPTION 'material editor verified after remarks edit';
 EXCEPTION WHEN SQLSTATE 'PT403' THEN NULL; END;
 PERFORM set_config('fixture.actor','3',true);
 receipt:=erp_private.verify_party_bank_record(op,1,3);
 rev:=(receipt->>'revision')::bigint;
 ASSERT erp_private.bank_destination_current(1,1,rev);
 ASSERT NOT erp_private.bank_destination_current(1,1,rev-1);
 ASSERT erp_private.verify_party_bank_record(op,1,3)->>'replayed'='true';
 PERFORM set_config('fixture.actor','2',true);
 UPDATE public.party_bank_details SET is_primary=true,updated_by=2 WHERE id=1;
 ASSERT NOT erp_private.bank_destination_current(1,1,rev);
 ASSERT (SELECT NOT is_verified AND verified_by IS NULL AND verified_at IS NULL FROM public.party_bank_details WHERE id=1);
 PERFORM set_config('fixture.actor','3',true);
 BEGIN
   PERFORM erp_private.verify_party_bank_record(op,1,3);
   RAISE EXCEPTION 'stale verification replayed';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('fixture.actor','4',true);
 BEGIN
   PERFORM erp_private.verify_party_bank_record(gen_random_uuid(),1,rev+1);
   RAISE EXCEPTION 'missing verifier grant admitted';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 PERFORM set_config('fixture.actor','3',true);
 receipt:=erp_private.verify_party_bank_record(gen_random_uuid(),1,rev+1);
 ASSERT erp_private.bank_destination_current(1,1,(receipt->>'revision')::bigint);
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
SELECT 'T23/T24 synthetic purchase review and bank verification passed';
