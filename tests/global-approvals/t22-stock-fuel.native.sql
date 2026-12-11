\set ON_ERROR_STOP on
-- Standalone PostgreSQL 17 regression. Use a new local cluster owned by t22_owner
-- and a fresh database named t22_fixture or t22_fixture_<run>. Only synthetic data.
DO $$ BEGIN
 IF current_database() !~ '^t22_fixture(_[0-9]+)?$' OR current_user <> 't22_owner'
  OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet OR to_regnamespace('erp_private') IS NOT NULL
 THEN RAISE EXCEPTION 'Requires an empty, dedicated T22 fixture database'; END IF;
END $$;
DO $$ DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['authenticated','anon','service_role'] LOOP
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I',r); END IF;
 END LOOP;
END $$;
CREATE SCHEMA erp_private;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE TABLE public.owner_companies(id bigint PRIMARY KEY,legal_name_en text,status text DEFAULT 'active');
CREATE TABLE public.branches(id bigint PRIMARY KEY,owner_company_id bigint,branch_name_en text,status text DEFAULT 'active',operating_status text DEFAULT 'active');
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY,auth_user_id uuid,full_name text,status text DEFAULT 'active',must_change_password boolean DEFAULT false);
CREATE TABLE auth.users(id uuid PRIMARY KEY,deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid,not_after timestamptz);
CREATE TABLE public.permissions(id bigserial PRIMARY KEY,permission_code text,permission_name text,module_code text,action_code text,
 administrator_scope text,is_active boolean DEFAULT true);
CREATE TABLE public.roles(id bigint PRIMARY KEY,role_code text,is_active boolean DEFAULT true,is_system_role boolean DEFAULT false);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint);
CREATE TABLE public.user_roles(id bigserial PRIMARY KEY,user_profile_id bigint,role_id bigint,owner_company_id bigint,branch_id bigint,is_active boolean DEFAULT true);
CREATE TABLE public.employees(id bigint PRIMARY KEY);
CREATE TABLE public.hr_employee_categories(id bigint PRIMARY KEY);
CREATE TABLE public.work_sites(id bigint PRIMARY KEY,site_name text);
CREATE TABLE public.parties(id bigint PRIMARY KEY,display_name text);
CREATE TABLE public.dms_documents(id bigint PRIMARY KEY);
CREATE TABLE public.dms_document_versions(id bigint PRIMARY KEY,document_id bigint,unlinked_at timestamptz);
CREATE TABLE public.dms_document_files(id bigint PRIMARY KEY,document_id bigint,version_id bigint,deleted_at timestamptz,file_role text,
 sha256_hash text,file_size_bytes bigint,storage_bucket text,storage_path text,integrity_status text);
CREATE TABLE public.dms_document_links(document_id bigint,entity_id bigint,entity_type text,deleted_at timestamptz);
CREATE TABLE erp_private.fleet_assets(id bigint PRIMARY KEY,status text,company_id bigint,branch_id bigint);
CREATE TABLE erp_private.t10_job_cycles(id bigint PRIMARY KEY,assessment_id bigint,state text,cycle int,revision int);
CREATE TABLE erp_private.t10_assessments(id bigint PRIMARY KEY,company_id bigint,branch_id bigint,asset_id bigint);

-- Test doubles are limited to upstream identity, DMS and Fleet boundaries.
-- Real T02 scope and replay, shared eligibility, T11 commands, movements and RLS run below.
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT current_setting('fixture.actor')::bigint $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT auth_user_id FROM public.user_profiles WHERE id=public.current_user_profile_id() $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('session_id',auth.uid()) $$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT auth.uid() IS NOT NULL $$;
CREATE FUNCTION erp_private.administrator_assignment_shape(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT $2 IS NOT NULL $$;
CREATE FUNCTION erp_private.t05_fields(d jsonb,k text[]) RETURNS boolean LANGUAGE sql AS $$ SELECT coalesce(jsonb_typeof(d)='object' AND d-k='{}',false) $$;
CREATE FUNCTION erp_private.t10_text(d jsonb,k text,n int) RETURNS text LANGUAGE plpgsql AS $$
BEGIN IF coalesce(length(btrim(d->>k)),0) NOT BETWEEN 1 AND n THEN RAISE invalid_parameter_value; END IF; RETURN btrim(d->>k); END $$;
CREATE FUNCTION erp_private.t07_party_allowed(bigint,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=1 AND $2=1 AND $3=10 $$;
CREATE FUNCTION erp_private.t06_site_allowed(bigint,bigint,bigint,date,date) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=1 AND $2=1 AND $3=10 $$;
CREATE FUNCTION erp_private.t06_operation_scope(bigint) RETURNS TABLE(company_id bigint,branch_id bigint) LANGUAGE sql AS $$
 SELECT company_id,branch_id FROM erp_private.fleet_assets WHERE id=$1 $$;
CREATE FUNCTION erp_private.t10_original(bigint,jsonb,text[]) RETURNS boolean LANGUAGE sql AS $$
 SELECT $1=1 AND $2='{"document":1,"version":1,"file":1}' AND current_setting('fixture.evidence')='yes' $$;
\ir ../../supabase/migrations/20261119092724_hr_t02_integrated_authority_policy.sql
\ir ../../supabase/migrations/20261119222800_supply_t11_foundation.sql
\ir ../../supabase/migrations/20261119224200_supply_t11_stock_movements.sql
\ir ../../supabase/migrations/20261119225600_supply_t11_receipts_and_fuel.sql
CREATE FUNCTION erp_private.t05_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$
 SELECT erp_private.t02_has_scope($1,$2,$3) $$;
\ir ../../supabase/migrations/20261119230800_supply_t11_workspaces.sql
\ir ../../supabase/migrations/20261123020008_supply_procurement_receipt_history.sql
\ir ../../supabase/migrations/20261211120100_global_approval_policies.sql
\ir ../../supabase/migrations/20261123020010_erp_current_auth_graph.sql
\ir ../../supabase/migrations/20261211120300_global_assignment_scope.sql
\ir ../../supabase/migrations/20261211120400_global_approval_policy.sql
\ir ../../supabase/migrations/20261211122200_global_stock_fuel_receipts.sql

BEGIN;
INSERT INTO public.owner_companies(id) VALUES(1),(2);
INSERT INTO public.branches(id,owner_company_id) VALUES(10,1),(11,1),(20,2);
INSERT INTO public.user_profiles(id,auth_user_id) SELECT n,gen_random_uuid() FROM generate_series(1,4) n;
INSERT INTO auth.users(id) SELECT auth_user_id FROM public.user_profiles;
INSERT INTO auth.sessions SELECT auth_user_id,auth_user_id,now()+interval '1 hour' FROM public.user_profiles;
INSERT INTO public.roles(id,role_code) VALUES(1,'stores'),(2,'review'),(3,'inspector'),(4,'other');
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id) VALUES(1,1,1,10),(2,2,1,10),(3,3,1,10),(4,4,1,11),(4,4,2,20);
INSERT INTO public.role_permissions SELECT r.id,p.id FROM public.roles r CROSS JOIN public.permissions p WHERE
 (r.id=1 AND p.permission_code IN('supply.stock','supply.purchase','supply.fuel','supply.request','supply.approve'))
 OR (r.id=2 AND p.permission_code='supply.approve') OR r.id IN(3,4);
INSERT INTO public.work_sites VALUES(1);
INSERT INTO public.parties VALUES(1);
INSERT INTO public.dms_documents VALUES(1);
INSERT INTO public.dms_document_versions(id) VALUES(1);
INSERT INTO public.dms_document_files(id) VALUES(1);
INSERT INTO erp_private.fleet_assets VALUES(1,'active',1,10);
INSERT INTO erp_private.t11_policies(company_id,branch_id,domain,owner_profile,proposed_by,reason,decision,decided_at,decided_by)
 SELECT 1,10,d,2,1,'Scoped pilot','accepted',now(),2 FROM unnest(ARRAY['stock','purchasing']) d;
INSERT INTO erp_private.t11_units(company_id,code,decimal_places) VALUES(1,'L',3);
INSERT INTO erp_private.t11_items(company_id,code,name,unit_id,kind,trace) VALUES(1,'DS','Diesel',1,'fuel','none');
INSERT INTO erp_private.t11_owners(company_id,branch_id,code) VALUES(1,10,'OWN');
INSERT INTO erp_private.t11_bins(company_id,branch_id,site_id,store,code,kind) VALUES(1,10,1,'MAIN','A','available'),(1,10,1,'MAIN','H','quarantine');
INSERT INTO erp_private.t11_purchase_lines(company_id,branch_id,supplier_id,item_id,owner_id,reference,line_no,quantity,prepared_by,approved_by,approved_at,reason)
 VALUES(1,10,1,1,1,'PO',1,10,1,3,now(),'Verified order');

SET LOCAL fixture.actor='1';
SET LOCAL fixture.evidence='yes';
DO $$
DECLARE vote jsonb; receipt jsonb; movement jsonb; payload jsonb; nonce uuid:=gen_random_uuid(); qnonce uuid:=gen_random_uuid();
 fuel_nonce uuid:=gen_random_uuid(); verify_nonce uuid:=gen_random_uuid(); post_nonce uuid:=gen_random_uuid();
BEGIN
 IF has_function_privilege('anon','public.t11_stock_command(uuid,bigint,text,jsonb)','EXECUTE')
   OR has_function_privilege('authenticated','erp_private.t22_reviewer_current(bigint,bigint,bigint)','EXECUTE')
   OR has_table_privilege('authenticated','erp_private.t11_reviews','UPDATE') THEN RAISE EXCEPTION 'Privilege leak'; END IF;
 SET LOCAL ROLE authenticated;
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'opening','{"bin":1,"item":1,"owner":1,"quantity":8,"uom":1,"reason":"Opening"}');
 BEGIN PERFORM public.t11_stock_command(gen_random_uuid(),10,'decide','{"review":1,"outcome":"approved","post":true,"reason":"Self"}');
  RAISE EXCEPTION 'Self approval'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 SET LOCAL fixture.actor='2';
 BEGIN PERFORM public.t11_stock_command(gen_random_uuid(),10,'decide','{"review":1,"outcome":"approved","post":true,"reason":"Forbidden"}');
  RAISE EXCEPTION 'Approval grant allowed physical posting'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 vote:=public.t11_stock_command(gen_random_uuid(),10,'decide','{"review":1,"outcome":"approved","reason":"Check"}');
 RESET ROLE;
 IF public.t11_supply_workspace(10,'inventory')#>>'{reviews,0,posting_pending}' IS DISTINCT FROM 'true'
   OR vote->>'posted' IS DISTINCT FROM 'false' OR EXISTS(SELECT FROM erp_private.t11_movements)
   OR (SELECT on_hand FROM erp_private.t11_layers WHERE id=1)<>0 THEN RAISE EXCEPTION 'Vote posted stock'; END IF;
 SET LOCAL fixture.actor='1';
 payload:='{"review":1,"reason":"Post"}';
 UPDATE public.user_roles SET is_active=false WHERE user_profile_id=2;
 BEGIN PERFORM public.t11_stock_command(post_nonce,10,'post',payload);
  RAISE EXCEPTION 'Revoked reviewer was accepted'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 UPDATE public.user_roles SET is_active=true WHERE user_profile_id=2;
 INSERT INTO erp_private.t02_role_validity(assignment_id,valid_until)
 SELECT id,now()-interval '1 hour' FROM public.user_roles WHERE user_profile_id=2;
 BEGIN PERFORM public.t11_stock_command(post_nonce,10,'post',payload);
  RAISE EXCEPTION 'Expired grant was accepted'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 UPDATE erp_private.t02_role_validity SET valid_until=now()+interval '1 hour';
 BEGIN
  UPDATE erp_private.t11_reviews SET quantity=9 WHERE id=1;
  PERFORM public.t11_stock_command(post_nonce,10,'post',payload);
  RAISE EXCEPTION 'Altered quantity was accepted'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN
  INSERT INTO erp_private.t11_policies(company_id,branch_id,domain,owner_profile,proposed_by,reason,decision,decided_at,decided_by)
   VALUES(1,10,'stock',2,1,'Replaced policy','accepted',now(),2);
  PERFORM public.t11_stock_command(post_nonce,10,'post',payload);
  RAISE EXCEPTION 'Replaced route was accepted'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 movement:=public.t11_stock_command(post_nonce,10,'post',payload);
 IF public.t11_supply_workspace(10,'inventory')#>>'{reviews,0,posting_pending}' IS DISTINCT FROM 'false'
  OR public.t11_stock_command(post_nonce,10,'post',payload) IS DISTINCT FROM movement||'{"replayed":true}'
  OR (SELECT count(*) FROM erp_private.t11_movements WHERE review_id=1)<>1 THEN RAISE EXCEPTION 'Opening duplicated'; END IF;
 BEGIN PERFORM public.t11_stock_command(gen_random_uuid(),10,'post',payload);
  RAISE EXCEPTION 'New operation posted the same adjustment'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'count','{"layer":1,"uom":1,"revision":2,"quantity":6,"reason":"Recount"}');
 SET LOCAL fixture.actor='3';
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'decide','{"review":2,"outcome":"approved","post":true,"reason":"Confirm discrepancy"}');
 IF (SELECT on_hand FROM erp_private.t11_layers WHERE id=1)<>6 OR (SELECT sum(quantity) FROM erp_private.t11_movements WHERE review_id=2)<>2
 THEN RAISE EXCEPTION 'Wrong count adjustment'; END IF;
 SET LOCAL fixture.actor='1';
 payload:='{"purchase":1,"delivery_note":"DN-A","uom":1,"quantity":7,"accepted":3,"quarantined":3,"rejected":1,"bin":1,"quarantine_bin":2,"reason":"Physical delivery"}';
 receipt:=public.t11_purchase_command(nonce,10,'receive',payload);
 IF public.t11_purchase_command(nonce,10,'receive',payload) IS DISTINCT FROM receipt||'{"replayed":true}' THEN RAISE EXCEPTION 'Receive retry'; END IF;
 BEGIN PERFORM public.t11_purchase_command(gen_random_uuid(),10,'receive',payload||'{"delivery_note":"DN-B"}');
  RAISE EXCEPTION 'Overdelivery'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 SET LOCAL fixture.actor='3';
 payload:='{"receipt":1,"inspection_ref":"A","quantity":1,"uom":1,"outcome":"accepted","bin":1,"reason":"OK"}';
 receipt:=public.t11_purchase_command(qnonce,10,'quarantine',payload);
 IF public.t11_purchase_command(qnonce,10,'quarantine',payload) IS DISTINCT FROM receipt||'{"replayed":true}' THEN RAISE EXCEPTION 'Inspection retry'; END IF;
 BEGIN PERFORM public.t11_purchase_command(gen_random_uuid(),10,'quarantine',payload||'{"inspection_ref":" a "}');
  RAISE EXCEPTION 'Duplicate inspection'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.t11_purchase_command(gen_random_uuid(),10,'quarantine',payload||'{"inspection_ref":"B","quantity":2,"outcome":"rejected"}');
 SET LOCAL fixture.actor='1';
 PERFORM public.t11_purchase_command(gen_random_uuid(),10,'supplier-return',jsonb_build_object('receipt',1,'reference','RTN','uom',1,
  'quantity',2,'movement',(SELECT quarantine_movement FROM erp_private.t11_goods_receipts WHERE id=1),'reason','Rejected inspection'));
 IF (SELECT sum(on_hand) FROM erp_private.t11_layers WHERE bin_id=1)<>10 OR (SELECT sum(on_hand) FROM erp_private.t11_layers WHERE bin_id=2)<>0
  OR (SELECT erp_private.t11_procurement_receipt_data(r,1)#>>'{inspections,0,inspection_ref}'
      FROM erp_private.t11_goods_receipts r WHERE id=1) IS DISTINCT FROM 'A'
  OR (SELECT count(*) FROM erp_private.t11_movements)<>6 THEN RAISE EXCEPTION 'Receipt split, inspection or return balance incorrect'; END IF;
 payload:='{"source":"tank","source_ref":"T","source_bin":1,"source_item":1,"source_owner":1,"reference":"V1","litres":2,
  "meter_unit":"hours","meter_value":5,"evidence":{"document":1,"version":1,"file":1},"reason":"Meter"}'::jsonb||jsonb_build_object('occurred',now()-interval '1 minute');
 receipt:=public.t11_fuel_command(fuel_nonce,1,'record',payload);
 IF public.t11_fuel_command(fuel_nonce,1,'record',payload) IS DISTINCT FROM receipt||'{"replayed":true}' THEN RAISE EXCEPTION 'Voucher retry'; END IF;
 payload:='{"voucher":1,"reason":"Verified original"}';
 BEGIN PERFORM public.t11_fuel_command(verify_nonce,1,'verify',payload);
  RAISE EXCEPTION 'Fuel self acceptance'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 SET LOCAL fixture.actor='2';
 receipt:=public.t11_fuel_command(verify_nonce,1,'verify',payload);
 IF public.t11_fuel_command(verify_nonce,1,'verify',payload) IS DISTINCT FROM receipt||'{"replayed":true}'
  OR receipt->>'verified' IS DISTINCT FROM 'true' OR receipt->>'stock_movement' IS NOT NULL OR receipt->>'posted_cost' IS NOT NULL
  OR (SELECT count(*) FROM erp_private.t11_movements)<>6 THEN RAISE EXCEPTION 'Verification changed stock or cost'; END IF;
 BEGIN PERFORM public.t11_fuel_command(verify_nonce,1,'verify',payload||'{"reason":"Changed"}');
  RAISE EXCEPTION 'Changed replay'; EXCEPTION WHEN SQLSTATE 'P0409' THEN NULL; END;
 SET LOCAL fixture.evidence='no';
 BEGIN PERFORM public.t11_fuel_command(verify_nonce,1,'verify',payload);
  RAISE EXCEPTION 'Voucher replay after lost evidence'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SET LOCAL fixture.evidence='yes';
 BEGIN
  UPDATE erp_private.fleet_assets SET branch_id=11 WHERE id=1;
  PERFORM public.t11_fuel_command(verify_nonce,1,'verify',payload);
  RAISE EXCEPTION 'Reassigned asset disclosed old acceptance'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SET LOCAL fixture.actor='4';
 BEGIN PERFORM public.t11_stock_command(post_nonce,10,'post','{"review":1,"reason":"Post"}');
  RAISE EXCEPTION 'Mixed assignments'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SET LOCAL fixture.actor='1';
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'demand','{"fuel":1,"source_line":"V1","item":1,"owner":1,"quantity":2,"uom":1,"reason":"Verified fuel"}');
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'reserve','{"layer":1,"demand":1,"reference":"FUEL","quantity":2,"uom":1,"reason":"Dispense"}');
 payload:='{"reservation":1,"reason":"Book fuel"}';
 nonce:=gen_random_uuid();
 BEGIN
  UPDATE public.user_roles SET is_active=false WHERE user_profile_id=2;
  PERFORM public.t11_stock_command(nonce,10,'complete',payload);
  RAISE EXCEPTION 'Fuel posted after reviewer lost authority'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 receipt:=public.t11_stock_command(nonce,10,'complete',payload);
 IF public.t11_stock_command(nonce,10,'complete',payload) IS DISTINCT FROM receipt||'{"replayed":true}'
  OR (SELECT count(*) FROM erp_private.t11_movements WHERE reservation_id=1)<>1
  OR (SELECT on_hand FROM erp_private.t11_layers WHERE id=1)<>4 THEN RAISE EXCEPTION 'Fuel issue duplicated or wrong balance'; END IF;
 BEGIN
  UPDATE auth.sessions SET not_after=now()-interval '1 minute' WHERE user_id=auth.uid();
  PERFORM public.t11_stock_command(nonce,10,'complete',payload);
  RAISE EXCEPTION 'Expired session replayed fuel issue'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- Transfer and linked reversal retain one posting, separate sender and receiver.
 INSERT INTO erp_private.t11_bins(company_id,branch_id,site_id,store,code,kind) VALUES(1,10,1,'MAIN','B','available');
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'reserve','{"layer":1,"destination":3,"reference":"XFER","quantity":1,"uom":1,"reason":"Transfer"}');
 payload:='{"reservation":2,"reason":"Physical transfer"}';
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'send',payload);
 BEGIN PERFORM public.t11_stock_command(gen_random_uuid(),10,'complete',payload);
  RAISE EXCEPTION 'Sender received own transfer'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 SET LOCAL fixture.actor='3';
 nonce:=gen_random_uuid();
 receipt:=public.t11_stock_command(nonce,10,'complete',payload);
 IF public.t11_stock_command(nonce,10,'complete',payload) IS DISTINCT FROM receipt||'{"replayed":true}'
  OR (SELECT count(*) FROM erp_private.t11_movements WHERE reservation_id=2)<>1
  OR (SELECT on_hand FROM erp_private.t11_layers WHERE bin_id=3)<>1 THEN RAISE EXCEPTION 'Transfer retry'; END IF;
 SET LOCAL fixture.actor='1';
 movement:=public.t11_stock_command(gen_random_uuid(),10,'correction',jsonb_build_object('movement',receipt->'movement',
  'mode','reverse','quantity',1,'uom',1,'reason','Reverse transfer'));
 SET LOCAL fixture.actor='2';
 PERFORM public.t11_stock_command(gen_random_uuid(),10,'decide',jsonb_build_object('review',movement->'id','outcome','approved','reason','Independent check'));
 SET LOCAL fixture.actor='1';
 payload:=jsonb_build_object('review',movement->'id','reason','Post reversal');
 BEGIN
  UPDATE erp_private.t11_layers SET revision=revision+1 WHERE bin_id=3;
  PERFORM public.t11_stock_command(gen_random_uuid(),10,'post',payload);
  RAISE EXCEPTION 'Stale destination reversal'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 nonce:=gen_random_uuid();
 movement:=public.t11_stock_command(nonce,10,'post',payload);
 IF public.t11_stock_command(nonce,10,'post',payload) IS DISTINCT FROM movement||'{"replayed":true}'
  OR (SELECT count(*) FROM erp_private.t11_movements WHERE linked_movement=(receipt->>'movement')::bigint)<>1
  OR (SELECT on_hand FROM erp_private.t11_layers WHERE bin_id=3)<>0
  OR (SELECT on_hand FROM erp_private.t11_layers WHERE id=1)<>4 THEN RAISE EXCEPTION 'Transfer reversal retry'; END IF;
END $$;
-- Shadow the actual native material revisions. Publishing a simulation must
-- neither vote nor write a second effect. Roll it back and replay native state.
SAVEPOINT before_shadow;
DO $$
DECLARE row_ record; policy_ jsonb; route_ jsonb; facts_ jsonb; checked int:=0;
 receipts_ bigint; movements_ bigint; reviews_ bigint; fuel_ bigint;
BEGIN
 SELECT count(*) INTO receipts_ FROM erp_private.t02_operation_receipts;
 SELECT count(*) INTO movements_ FROM erp_private.t11_movements;
 SELECT count(*) INTO reviews_ FROM erp_private.t11_reviews WHERE posted_at IS NOT NULL;
 SELECT count(*) INTO fuel_ FROM erp_private.t11_fuel_vouchers WHERE accepted_at IS NOT NULL;
 FOR row_ IN
  SELECT 'supply.stock.adjust' AS action,b.company_id,b.branch_id,r.kind AS subtype,r.decision_digest AS revision
  FROM erp_private.t11_reviews r JOIN erp_private.t11_layers l ON l.id=r.layer_id
  JOIN erp_private.t11_bins b ON b.id=l.bin_id WHERE r.outcome='approved'
  UNION ALL
  SELECT 'supply.fuel.verify',v.company_id,v.branch_id,v.source_kind,
   erp_private.t02_digest(jsonb_build_array(v.id,v.asset_id,v.source_bin,v.source_item,v.source_owner,v.litres,v.document_id,v.version_id,v.file_id))
  FROM erp_private.t11_fuel_vouchers v WHERE v.accepted_at IS NOT NULL
 LOOP
  checked:=checked+1;
  facts_:=jsonb_build_object('revision',row_.revision);
  IF erp_private.global_approval_policy(row_.action,row_.company_id,row_.branch_id,row_.subtype,facts_) IS NOT NULL
   THEN RAISE EXCEPTION 'An unconfigured route resolved'; END IF;
  policy_:=jsonb_build_object('policyId',gen_random_uuid(),'version',1,'status','published','module','supply',
   'action',row_.action,'subtype',row_.subtype,'companyId',row_.company_id,'branchId',row_.branch_id,
   'mode','single','steps','[{"roleId":2,"rule":"one"}]'::jsonb,'conditions',facts_,
   'effectiveFrom',now()-interval '1 hour','effectiveUntil',NULL,'inheritGlobal',false);
  INSERT INTO erp_private.global_approval_policies(policy_id,version,company_id,branch_id,definition,status,author_id,publisher_id)
   VALUES((policy_->>'policyId')::uuid,1,row_.company_id,row_.branch_id,policy_,'published',1,3);
  route_:=erp_private.global_approval_policy(row_.action,row_.company_id,row_.branch_id,row_.subtype,facts_);
  IF route_ IS DISTINCT FROM policy_
    OR erp_private.global_approval_policy(row_.action,1,11,row_.subtype,facts_) IS NOT NULL
    OR erp_private.global_approval_policy(row_.action,2,20,row_.subtype,facts_) IS NOT NULL
    OR erp_private.global_approval_policy(row_.action,1,10,row_.subtype,'{"revision":"stale"}') IS NOT NULL THEN
   RAISE EXCEPTION 'Shadow rule failed scope or revision matching'; END IF;
 END LOOP;
 IF checked<>4 OR (SELECT count(*) FROM erp_private.t02_operation_receipts)<>receipts_
   OR (SELECT count(*) FROM erp_private.t11_movements)<>movements_
   OR (SELECT count(*) FROM erp_private.t11_reviews WHERE posted_at IS NOT NULL)<>reviews_
   OR (SELECT count(*) FROM erp_private.t11_fuel_vouchers WHERE accepted_at IS NOT NULL)<>fuel_
 THEN RAISE EXCEPTION 'Shadow route missed a decision or changed native effects'; END IF;
END $$;
ROLLBACK TO before_shadow;
DO $$ DECLARE saved erp_private.t02_operation_receipts; BEGIN
 SELECT * INTO STRICT saved FROM erp_private.t02_operation_receipts
  WHERE domain='t11-stock' AND operation_id=(SELECT post_operation FROM erp_private.t11_reviews WHERE kind='reverse');
 IF EXISTS(SELECT FROM erp_private.global_approval_policies)
  OR public.t11_stock_command(saved.operation_id,10,'post',jsonb_build_object('review',saved.receipt->'id','reason','Post reversal'))
     IS DISTINCT FROM saved.receipt||'{"replayed":true}'
  OR (SELECT count(*) FROM erp_private.t11_movements WHERE kind='reverse')<>1 THEN
  RAISE EXCEPTION 'Removing shadow routes broke native recovery'; END IF;
END $$;
ROLLBACK;
SELECT 'PASS T22 stock decisions, split authority, partial receipt, quarantine, rejection, return, voucher verification one fuel issue, transfer reversal, four shadow comparisons and rollback';
