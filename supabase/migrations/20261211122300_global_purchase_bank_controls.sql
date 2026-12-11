BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Verification itself changes updated_by. Keep the editor separately, including
-- across subsequent remarks-only edits. Unknown historical provenance is held.
LOCK TABLE public.party_bank_details IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE erp_private.party_bank_material_editors (
  bank_detail_id bigint PRIMARY KEY REFERENCES public.party_bank_details(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  editor_id bigint REFERENCES public.user_profiles(id) ON DELETE SET NULL
);
ALTER TABLE erp_private.party_bank_material_editors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.party_bank_material_editors FROM PUBLIC, anon, authenticated, service_role;

-- Revision 1 is the unchanged original. For changed rows use recorded field
-- history, never infer an editor from the last verifier or a remarks update.
INSERT INTO erp_private.party_bank_material_editors(bank_detail_id,editor_id)
SELECT b.id, CASE WHEN b.workspace_revision=1 THEN b.created_by ELSE last_edit.actor_user_profile_id END
FROM public.party_bank_details b
LEFT JOIN LATERAL (
  SELECT a.actor_user_profile_id FROM public.audit_logs a
  WHERE a.entity_name='party_bank_details' AND a.entity_id=b.id AND a.action='update'
    AND (a.new_values->'fields') ?| ARRAY['bank_id','bank_name_text','account_holder_name','account_number',
       'iban','swift_code','currency_id','branch_name','country_id','verification_document_id','is_active','is_primary']
  ORDER BY a.id DESC LIMIT 1
) last_edit ON true;

CREATE FUNCTION erp_private.guard_bank_destination() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor bigint:=public.current_user_profile_id();
BEGIN
 IF TG_OP='UPDATE' AND OLD.created_by IS DISTINCT FROM NEW.created_by AND NEW.created_by IS NOT NULL THEN
   RAISE EXCEPTION 'Bank maker cannot change' USING ERRCODE='42501';
 END IF;
 IF TG_OP='INSERT' OR
    ROW(NEW.party_id,NEW.bank_id,NEW.bank_name_text,NEW.account_holder_name,NEW.account_number,NEW.iban,
        NEW.swift_code,NEW.currency_id,NEW.branch_name,NEW.country_id,NEW.verification_document_id,NEW.is_active,NEW.is_primary)
    IS DISTINCT FROM
    ROW(OLD.party_id,OLD.bank_id,OLD.bank_name_text,OLD.account_holder_name,OLD.account_number,OLD.iban,
        OLD.swift_code,OLD.currency_id,OLD.branch_name,OLD.country_id,OLD.verification_document_id,OLD.is_active,OLD.is_primary) THEN
   IF TG_OP='INSERT' AND actor IS NOT NULL THEN NEW.created_by:=actor; END IF;
   NEW.is_verified:=false;
   NEW.verified_by:=NULL;
   NEW.verified_at:=NULL;
   IF TG_OP='INSERT' THEN
     INSERT INTO erp_private.party_bank_material_editors(bank_detail_id,editor_id) VALUES(NEW.id,actor)
       ON CONFLICT (bank_detail_id) DO NOTHING;
   ELSE
     INSERT INTO erp_private.party_bank_material_editors(bank_detail_id,editor_id) VALUES(NEW.id,actor)
       ON CONFLICT (bank_detail_id) DO UPDATE SET editor_id=excluded.editor_id;
   END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION erp_private.guard_bank_destination() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER f06_bank_destination BEFORE INSERT OR UPDATE ON public.party_bank_details
 FOR EACH ROW EXECUTE FUNCTION erp_private.guard_bank_destination();

-- The caller must already have authorization for the payment and provide the
-- exact reviewed revision. No payment authorization is granted by this check.
CREATE FUNCTION erp_private.bank_destination_current(p_party bigint,p_bank bigint,p_revision bigint)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path='' AS $$
 SELECT EXISTS(
   SELECT 1 FROM public.party_bank_details b
   JOIN erp_private.party_bank_material_editors e ON e.bank_detail_id=b.id
   JOIN public.parties p ON p.id=b.party_id AND p.is_active
   WHERE b.id=p_bank AND b.party_id=p_party AND b.workspace_revision=p_revision
     AND b.is_active AND b.is_verified AND b.verified_at IS NOT NULL
     AND b.verified_by<>b.created_by AND b.verified_by<>e.editor_id
   FOR SHARE OF b,e,p
 );
$$;
REVOKE ALL ON FUNCTION erp_private.bank_destination_current(bigint,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION erp_private.verify_party_bank_record(p_operation uuid,p_id bigint,p_revision bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor bigint;editor bigint;system_admin boolean;parent_id bigint;parent public.parties%rowtype;
 current_row public.party_bank_details%rowtype;previous erp_private.master_lifecycle_receipts%rowtype;
 h text;result jsonb;changed boolean;
begin
 if auth.uid() is null or public.f03_current_session_valid() is not true or erp_private.business_principal_is_active() is not true then raise exception 'Permission denied' using errcode='42501';end if;
 if p_operation is null or p_id is null or p_id not between 1 and 9007199254740991 or p_revision is null or p_revision<1 then
  raise exception 'Invalid verification contract' using errcode='22023';
 end if;
 perform pg_advisory_xact_lock(hashtextextended('f06-master-lifecycle:'||auth.uid()::text||':'||p_operation::text,0));
 perform pg_advisory_xact_lock(hashtextextended('f06-geography-relations',0));
 perform pg_advisory_xact_lock(hashtextextended('f06-party-relations',0));
 actor:=public.current_user_profile_id();system_admin:=coalesce(public.current_user_is_global_admin()
   and public.current_user_has_role('system_admin'),false);
 if actor is null or (system_admin or erp_private.approval_assignment_permits(actor,null,null,null,array['master_data.parties.verify_bank_details'])) is not true
  or (system_admin or erp_private.approval_assignment_permits(actor,null,null,null,array['master_data.parties.view_bank_details'])
       or erp_private.approval_assignment_permits(actor,null,null,null,array['master_data.parties.manage_bank_details'])) is not true then
  raise exception 'Verification and read permission required' using errcode='42501';
 end if;
 h:=encode(sha256(convert_to(jsonb_build_array('party-bank-verification',p_id,p_revision)::text,'UTF8')),'hex');
 select r.* into previous from erp_private.master_lifecycle_receipts r where r.actor=auth.uid() and r.operation_id=p_operation;
 if found and previous.request_hash<>h then raise exception 'Operation input changed' using errcode='22023';end if;
 select party_id into parent_id from public.party_bank_details where id=p_id;
 if not found then raise exception 'Record not found' using errcode='PT404';end if;
 select * into parent from public.parties where id=parent_id for share;
 if not found or parent.is_active is not true or (parent.is_locked and not system_admin) then raise exception 'Parent unavailable' using errcode='42501';end if;
 select * into current_row from public.party_bank_details where id=p_id for update;
 if not found then raise exception 'Record not found' using errcode='PT404';end if;
 select editor_id into editor from erp_private.party_bank_material_editors where bank_detail_id=p_id for share;
 if current_row.is_active is not true or current_row.party_id is distinct from parent.id
    or public.f03_current_session_valid() is not true or actor is distinct from public.current_user_profile_id() then
   raise exception 'Bank details unavailable' using errcode='42501';
 end if;
 if current_row.created_by is null or editor is null then
   raise exception 'Bank editor history unavailable' using errcode='42501';
 end if;
 if actor=current_row.created_by or actor=editor then
   raise exception 'Independent bank verifier required' using errcode='PT403';
 end if;
 if previous.operation_id is not null then
   if (previous.result->>'revision')::bigint is distinct from current_row.workspace_revision
     or not erp_private.bank_destination_current(parent_id,p_id,current_row.workspace_revision) then
     raise exception 'Bank destination changed since verification' using errcode='PT409';
   end if;
   return previous.result||jsonb_build_object('replayed',true);
 end if;
 if current_row.workspace_revision<>p_revision then raise exception 'Record changed since review' using errcode='PT409';end if;
 changed:=not erp_private.bank_destination_current(parent_id,p_id,current_row.workspace_revision);
 if changed then
  update public.party_bank_details set is_verified=true,verified_by=actor,verified_at=clock_timestamp(),updated_by=actor
   where id=p_id returning * into current_row;
  insert into public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
   values(actor,'MASTER_DATA','party_bank_details',p_id,current_row.bank_detail_code,'verify',
    jsonb_build_object('operation_id',p_operation,'revision',current_row.workspace_revision::text,'is_verified',true));
 end if;
 result:=jsonb_build_object('id',p_id,'revision',current_row.workspace_revision::text,'changed',changed,'replayed',false);
 insert into erp_private.master_lifecycle_receipts(actor,operation_id,request_hash,entity,record_id,result)
  values(auth.uid(),p_operation,h,'party_bank_details',p_id,result);
 return result;
end$$;

-- A return/rejection closes this immutable line. Corrections are fresh lines
-- through the original prepare path, with a permanent link to the source.
CREATE TABLE erp_private.t11_purchase_dispositions (
 purchase_id bigint PRIMARY KEY REFERENCES erp_private.t11_purchase_lines(id),
 outcome text NOT NULL CHECK(outcome IN ('returned','rejected')),
 reviewer bigint NOT NULL REFERENCES public.user_profiles(id),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 1000),
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 operation_id uuid NOT NULL
);
CREATE TABLE erp_private.t11_purchase_corrections (
 original_id bigint PRIMARY KEY REFERENCES erp_private.t11_purchase_dispositions(purchase_id),
 replacement_id bigint UNIQUE NOT NULL REFERENCES erp_private.t11_purchase_lines(id),
 operation_id uuid NOT NULL,
 CHECK(original_id<>replacement_id)
);
ALTER TABLE erp_private.t11_purchase_dispositions ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.t11_purchase_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.t11_purchase_dispositions,erp_private.t11_purchase_corrections FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX t11_pending_purchase_scope ON erp_private.t11_purchase_lines(company_id,branch_id,id) WHERE approved_at IS NULL;

CREATE FUNCTION erp_private.guard_purchase_disposition() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF NEW.approved_at IS NOT NULL AND OLD.approved_at IS NULL THEN
   IF EXISTS(SELECT 1 FROM erp_private.t11_purchase_dispositions WHERE purchase_id=OLD.id) THEN
     RAISE EXCEPTION 'This purchase line is closed' USING ERRCODE='PT409';
   END IF;
   -- Legacy quantity approval must not bypass a published commitment rule.
   -- Native T11 has neither prices nor an authoritative conversion/tax basis.
   -- Supply no invented money facts. Missing inputs raise PT409 in the resolver.
   IF erp_private.global_approval_policy('supply.purchase.commit',OLD.company_id,OLD.branch_id,NULL,'{}'::jsonb) IS NOT NULL THEN
     RAISE EXCEPTION 'Commitment review requires a priced basis and a completed policy decision' USING ERRCODE='PT409';
   END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION erp_private.guard_purchase_disposition() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER t11_purchase_disposition_guard BEFORE UPDATE OF approved_at ON erp_private.t11_purchase_lines
 FOR EACH ROW EXECUTE FUNCTION erp_private.guard_purchase_disposition();

CREATE FUNCTION public.t11_purchase_review_queue(p_branch bigint,p_queue text,p_search text,p_page integer,p_page_size integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE company bigint; actor bigint:=public.current_user_profile_id(); result jsonb;
 term text:=lower(btrim(coalesce(p_search,''))); reviewing boolean:=p_queue='purchase-approval';
BEGIN
 IF p_queue IS NULL OR p_queue NOT IN ('purchase-approval','purchase-correction') OR length(term)>120
    OR p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000
    OR p_page_size IS NULL OR p_page_size NOT BETWEEN 1 AND 100 THEN
   RAISE EXCEPTION 'Invalid purchase queue page' USING ERRCODE='22023';
 END IF;
 SELECT owner_company_id INTO company FROM public.branches WHERE id=p_branch;
 IF company IS NULL OR actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE OR
    erp_private.t05_scope(CASE WHEN reviewing THEN 'supply.purchase.approve' ELSE 'supply.purchase' END,company,p_branch) IS NOT TRUE
 THEN RETURN NULL; END IF;
 IF NOT EXISTS(
    SELECT 1 FROM (
      SELECT decision,owner_profile FROM erp_private.t11_policies
      WHERE company_id=company AND branch_id=p_branch AND domain='purchasing' AND decided_at IS NOT NULL
      ORDER BY id DESC LIMIT 1
    ) policy JOIN public.user_profiles owner ON owner.id=policy.owner_profile
    WHERE policy.decision='accepted' AND owner.status='active' AND NOT owner.must_change_password
 ) THEN RAISE EXCEPTION 'Purchasing route unavailable' USING ERRCODE='PT409'; END IF;
 WITH candidates AS MATERIALIZED (
   SELECT l.id,l.reference||' / '||l.line_no AS label,i.code||' - '||i.name AS item,u.code AS unit,l.quantity,
    CASE WHEN erp_private.t11_party(v.id,company,p_branch) THEN v.display_name END AS supplier,
    CASE WHEN reviewing THEN l.reason ELSE decision.reason END AS reason
   FROM erp_private.t11_purchase_lines l
   JOIN erp_private.t11_items i ON i.id=l.item_id AND i.company_id=company
   JOIN erp_private.t11_units u ON u.id=i.unit_id AND u.company_id=company
   JOIN public.parties v ON v.id=l.supplier_id
   LEFT JOIN erp_private.t11_purchase_dispositions decision ON decision.purchase_id=l.id
   LEFT JOIN erp_private.t11_purchase_corrections correction ON correction.original_id=l.id
   WHERE l.company_id=company AND l.branch_id=p_branch AND l.approved_at IS NULL AND (
     (reviewing AND l.prepared_by<>actor AND decision.purchase_id IS NULL
       AND erp_private.t11_party(v.id,company,p_branch) AND v.is_active
       AND EXISTS(SELECT 1 FROM public.party_vendor_profiles profile
         JOIN public.party_approval_statuses status ON status.id=profile.vendor_approval_status_id AND status.is_active
         WHERE profile.party_id=v.id AND upper(status.approval_status_code)='APPROVED' AND profile.can_create_po
           AND (NOT profile.requires_comparison OR l.comparison_ref IS NOT NULL))
       AND (l.demand_id IS NULL OR EXISTS(
         SELECT 1 FROM erp_private.t11_demands d WHERE d.id=l.demand_id AND d.company_id=company AND d.branch_id=p_branch
           AND erp_private.t11_workshop_demand_current(d)
           AND d.quantity>=l.quantity+coalesce((SELECT sum(other.quantity) FROM erp_private.t11_purchase_lines other
             WHERE other.demand_id=d.id AND other.approved_at IS NOT NULL),0))))
     OR (NOT reviewing AND l.prepared_by=actor AND decision.outcome='returned' AND correction.original_id IS NULL)
   )
 ), matched AS MATERIALIZED (
   SELECT * FROM candidates WHERE term='' OR strpos(lower(concat_ws(' ',id,label,item,supplier)),term)>0
 ), page_rows AS (
   SELECT * FROM matched ORDER BY id LIMIT p_page_size OFFSET (p_page::bigint-1)*p_page_size
 )
 SELECT jsonb_build_object('queue',p_queue,'page',p_page,'pageSize',p_page_size,
   'totalCount',(SELECT count(*) FROM matched),'rows',coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id),'[]'::jsonb))
 INTO result FROM page_rows r;
 RETURN result;
END $$;

-- A client can authorize only a quantity. Monetary approval cannot be inferred
-- from quantity, unit valuation, an omitted amount or a caller-supplied limit.
CREATE FUNCTION public.t11_purchase_review(p_operation uuid,p_branch bigint,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE company bigint; actor bigint:=public.current_user_profile_id(); line erp_private.t11_purchase_lines;
 note text; outcome text; digest text; saved jsonb; result jsonb; reviewing boolean:=p_action='review';
BEGIN
 IF p_action IS NULL OR p_action NOT IN ('review','correct') OR p_operation IS NULL OR
    NOT erp_private.t05_fields(p_data,CASE WHEN reviewing THEN ARRAY['purchase','outcome','reason']
      ELSE ARRAY['previous','supplier','item','owner','demand','reference','line','uom','quantity','comparison','reason'] END) THEN
   RAISE EXCEPTION 'Invalid purchase review' USING ERRCODE='22023';
 END IF;
 SELECT owner_company_id INTO company FROM public.branches WHERE id=p_branch;
 IF actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE OR company IS NULL THEN
   RAISE EXCEPTION 'Purchase review unavailable' USING ERRCODE='42501';
 END IF;
 PERFORM erp_private.t11_scope(CASE WHEN reviewing THEN 'supply.purchase.approve' ELSE 'supply.purchase' END,company,p_branch);
 PERFORM erp_private.t11_pilot(company,p_branch,'purchasing');
 note:=erp_private.t10_text(p_data,'reason',1000);
 digest:=erp_private.t02_digest(jsonb_build_array(p_branch,p_action,p_data));
 saved:=erp_private.t02_replay('t11-purchase',p_operation,digest);
 IF saved IS NOT NULL THEN RETURN saved; END IF;
 outcome:=p_data->>'outcome';
 IF reviewing AND outcome='approved' THEN
   -- Preserve the native item -> order line -> demand lock order.
   result:=public.t11_purchase_command(gen_random_uuid(),p_branch,'approve',p_data-'outcome');
 ELSE
   SELECT * INTO line FROM erp_private.t11_purchase_lines
    WHERE id=(p_data->>(CASE WHEN reviewing THEN 'purchase' ELSE 'previous' END))::bigint
      AND branch_id=p_branch AND company_id=company FOR UPDATE;
   IF line.id IS NULL OR line.approved_at IS NOT NULL THEN
     RAISE EXCEPTION 'Purchase line unavailable' USING ERRCODE='PT409';
   END IF;
   IF reviewing THEN
     IF outcome IS NULL OR outcome NOT IN ('returned','rejected') OR actor=line.prepared_by OR
        EXISTS(SELECT 1 FROM erp_private.t11_purchase_dispositions WHERE purchase_id=line.id) THEN
       RAISE EXCEPTION 'Independent pending review required' USING ERRCODE='PT409';
     END IF;
     INSERT INTO erp_private.t11_purchase_dispositions(purchase_id,outcome,reviewer,reason,operation_id)
      VALUES(line.id,outcome,actor,note,p_operation);
     result:=jsonb_build_object('id',line.id,'purchase',line.id);
   ELSE
     IF actor<>line.prepared_by OR NOT EXISTS(
       SELECT 1 FROM erp_private.t11_purchase_dispositions d WHERE d.purchase_id=line.id AND d.outcome='returned'
         AND NOT EXISTS(SELECT 1 FROM erp_private.t11_purchase_corrections c WHERE c.original_id=line.id)
     ) THEN RAISE EXCEPTION 'Choose your uncorrected returned purchase line' USING ERRCODE='PT409'; END IF;
     result:=public.t11_purchase_command(gen_random_uuid(),p_branch,'prepare',p_data-'previous');
     INSERT INTO erp_private.t11_purchase_corrections(original_id,replacement_id,operation_id)
      VALUES(line.id,(result->>'id')::bigint,p_operation);
   END IF;
 END IF;
 RETURN erp_private.t02_save_receipt('t11-purchase',p_operation,digest,result);
END $$;

REVOKE ALL ON FUNCTION public.t11_purchase_review_queue(bigint,text,text,integer,integer),
 public.t11_purchase_review(uuid,bigint,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.t11_purchase_review_queue(bigint,text,text,integer,integer),
 public.t11_purchase_review(uuid,bigint,text,jsonb) TO authenticated;

-- Keep the existing bounded history projection and annotate only visible rows.
CREATE OR REPLACE FUNCTION public.t11_procurement_workspace(p_branch bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 WITH workspace AS MATERIALIZED (
   SELECT erp_private.t11_supply_workspace_projection(p_branch,'procurement',false) AS data
 )
 SELECT CASE WHEN data ? 'purchases' THEN jsonb_set(data,'{purchases}',(
   SELECT coalesce(jsonb_agg(item.value || jsonb_strip_nulls(jsonb_build_object(
     'disposition',CASE WHEN correction.original_id IS NOT NULL THEN 'corrected' ELSE decision.outcome END,
     'replacement',correction.replacement_id)) ORDER BY item.ordinality),'[]'::jsonb)
   FROM jsonb_array_elements(data->'purchases') WITH ORDINALITY item
   LEFT JOIN erp_private.t11_purchase_dispositions decision ON decision.purchase_id=(item.value->>'id')::bigint
   LEFT JOIN erp_private.t11_purchase_corrections correction ON correction.original_id=decision.purchase_id
 )) ELSE data END FROM workspace;
$$;
NOTIFY pgrst,'reload schema';
COMMIT;
