BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep historical decisions intact. A legacy self-approval cannot be consumed.
ALTER TABLE erp_private.fleet_loan_approvals ADD CONSTRAINT fleet_loan_independent_decision
 CHECK ((approved_at IS NULL)=(approved_by IS NULL) AND approved_by IS DISTINCT FROM requested_by) NOT VALID;

-- A prior decision is not a session. Recheck the named reviewer's durable
-- business authority under the same locks used by t02_has_scope.
CREATE FUNCTION erp_private.fleet_reviewer_current(
 p_profile bigint,p_capability text,p_company bigint,p_branch bigint
) RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
DECLARE assignment_id_found bigint;
BEGIN
 PERFORM 1 FROM public.user_profiles p WHERE p.id=p_profile AND p.status='active' AND NOT p.must_change_password FOR SHARE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM 1 FROM public.owner_companies c JOIN public.branches b ON b.owner_company_id=c.id
   WHERE c.id=p_company AND b.id=p_branch AND c.status='active' AND b.status='active'
     AND b.operating_status='active' FOR SHARE OF c,b;
 IF NOT FOUND THEN RETURN false; END IF;
 FOR assignment_id_found IN
   SELECT ur.id FROM public.user_roles ur JOIN public.roles r ON r.id=ur.role_id
   JOIN public.role_permissions g ON g.role_id=r.id JOIN public.permissions cap ON cap.id=g.permission_id
   WHERE ur.user_profile_id=p_profile AND ur.owner_company_id=p_company
     AND (ur.branch_id IS NULL OR ur.branch_id=p_branch)
     AND ur.is_active AND r.is_active AND cap.is_active AND cap.permission_code=p_capability
     AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
   ORDER BY ur.id FOR SHARE OF ur,r,g,cap
 LOOP
   IF NOT EXISTS(SELECT 1 FROM erp_private.t02_role_validity v
      WHERE v.assignment_id=assignment_id_found AND v.valid_until<=clock_timestamp()) THEN RETURN true; END IF;
 END LOOP;
 RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.fleet_reviewer_current(bigint,text,bigint,bigint)
 FROM PUBLIC,anon,authenticated,service_role;

-- An extension refers to the specific reviewed price and agreement. A shared
-- LPO is locked before reading approved net statements, just as at settlement.
ALTER TABLE erp_private.fleet_rental_extensions ADD COLUMN terms_id bigint REFERENCES erp_private.fleet_rental_terms(id);
CREATE FUNCTION erp_private.fleet_extension_terms(p_order bigint,p_terms bigint,p_previous timestamptz,p_until timestamptz)
RETURNS bigint LANGUAGE plpgsql SET search_path='' AS $$
DECLARE t erp_private.fleet_rental_terms; authority erp_private.fleet_lpo_authorities; held numeric; pending numeric;
BEGIN
 SELECT * INTO t FROM erp_private.fleet_rental_terms r WHERE r.id=p_terms AND r.order_id=p_order
   AND r.approved_at IS NOT NULL AND r.valid_during @> (p_previous AT TIME ZONE 'Asia/Dubai')::date
   AND r.valid_during @> ((p_until-interval '1 microsecond') AT TIME ZONE 'Asia/Dubai')::date FOR SHARE;
 IF t.id IS NULL OR NOT EXISTS (
    SELECT 1 FROM erp_private.fleet_operation_evidence ev
    JOIN public.dms_documents d ON d.id=ev.document_id
    JOIN public.dms_document_versions v ON v.id=ev.version_id
    JOIN public.dms_document_files f ON f.id=ev.file_id
    WHERE ev.id=t.agreement_evidence_id AND ev.order_id=p_order AND ev.purpose='agreement'
      AND (d.expiry_date IS NULL OR d.expiry_date>=((p_until-interval '1 microsecond') AT TIME ZONE 'Asia/Dubai')::date)
      AND erp_private.document_permission(d.id,'dms.documents.preview')
      AND erp_private.t07_evidence_is_current(ev.id) FOR SHARE OF d,v,f)
 THEN RAISE EXCEPTION 'Review current approved terms covering the extended rental' USING ERRCODE='PT409'; END IF;
 SELECT l.* INTO authority FROM erp_private.fleet_lpo_authorities l
   JOIN erp_private.fleet_operation_orders o ON o.company_id=l.company_id AND o.customer_id=l.customer_id
   WHERE o.id=p_order AND l.id=t.authority_id AND l.lpo_reference=t.lpo_reference
     AND l.currency_id=t.currency_id AND l.ceiling=t.ceiling FOR UPDATE OF l;
 IF NOT FOUND THEN RAISE EXCEPTION 'Rental LPO authority changed' USING ERRCODE='PT409'; END IF;
 SELECT coalesce(sum(s.amount),0) INTO held FROM erp_private.fleet_rental_statements s
   JOIN erp_private.fleet_rental_terms r ON r.id=s.terms_id AND r.authority_id=authority.id
   WHERE s.approved_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM erp_private.fleet_rental_statements n
      WHERE n.supersedes_id=s.id AND n.approved_at IS NOT NULL);
 -- Open extensions may share one LPO. Count the remaining duration once,
 -- including other orders, while the LPO row serializes competing approvals.
 SELECT coalesce(sum(round(r.unit_rate*extract(epoch FROM x.new_return-greatest(x.previous_return,statement_timestamp()))/3600,2)),0)
   INTO pending FROM erp_private.fleet_rental_extensions x
   JOIN erp_private.fleet_rental_terms r ON r.id=x.terms_id AND r.authority_id=authority.id AND r.unit='hour'
   JOIN erp_private.fleet_operation_assignments a ON a.id=x.assignment_id AND a.state='active'
   WHERE x.new_return>statement_timestamp();
 -- Only hourly usage has a native statement valuation. Do not invent
 -- conversion rates for trips, days, tonnage or fixed-price rentals.
 IF held+pending>=authority.ceiling OR (t.unit='hour'
     AND held+pending+round(t.unit_rate*extract(epoch FROM p_until-p_previous)/3600,2)>authority.ceiling)
 THEN RAISE EXCEPTION 'Review the extension against the remaining shared LPO ceiling' USING ERRCODE='PT409'; END IF;
 RETURN t.id;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.fleet_extension_terms(bigint,bigint,timestamptz,timestamptz)
 FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the installed T07 ownership, T10 availability and T19 evidence
-- changes. Refuse a different source shape instead of losing a later guard.
DO $migration$
DECLARE signature text; anchor text; replacement text; ddl text;
BEGIN
 FOR signature,anchor,replacement IN SELECT * FROM (VALUES
 ('public.t06_fleet_command(uuid,bigint,text,jsonb)',
  $a$IF loan_id IS NOT NULL THEN$a$,
  $b$IF loan_id IS NOT NULL AND p_action NOT IN ('approve-loan','checkout','transfer')
 THEN RAISE EXCEPTION 'This action cannot use a loan approval' USING ERRCODE='22023'; END IF;
 IF loan_id IS NOT NULL THEN$b$),
 ('public.t06_fleet_command(uuid,bigint,text,jsonb)',
  $a$AND NOT
    erp_private.t02_has_scope('fleet.custody.approve',loan.source_company_id,loan.source_branch_id)$a$,
  $b$AND NOT (
    erp_private.t02_has_scope('fleet.custody.approve',loan.source_company_id,loan.source_branch_id)
    AND erp_private.t02_has_scope('fleet.custody.approve',loan.destination_company_id,loan.destination_branch_id))$b$),
 ('public.t06_fleet_command(uuid,bigint,text,jsonb)',
  $a$OR (loan.source_company_id<>loan.destination_company_id AND actor=loan.requested_by)
  THEN RAISE EXCEPTION 'An independent, current cross-company loan decision is required'$a$,
  $b$OR actor=loan.requested_by
    OR ROW(current_scope.company_id,current_scope.branch_id) IS DISTINCT FROM ROW(loan.source_company_id,loan.source_branch_id)
    OR (loan.source_commitment_id IS NULL AND EXISTS (
        SELECT 1 FROM erp_private.fleet_commitments s WHERE s.asset_id=a.id AND s.status='active'))
    OR (loan.source_commitment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM erp_private.fleet_commitments s WHERE s.asset_id=a.id AND s.id=loan.source_commitment_id
          AND s.revision=loan.source_revision AND s.status='active' AND s.kind='custody'))
  THEN RAISE EXCEPTION 'An independent decision on the current loan is required'$b$),
 ('public.t06_fleet_command(uuid,bigint,text,jsonb)',
  $a$IF loan.approved_at IS NULL OR loan.used_by_commitment IS NOT NULL$a$,
  $b$IF loan.approved_at IS NULL OR loan.used_by_commitment IS NOT NULL OR loan.planned_return<=statement_timestamp()
     OR loan.approved_by IS NULL OR loan.approved_by=loan.requested_by
     OR (loan.source_company_id=loan.destination_company_id AND NOT (
       erp_private.fleet_reviewer_current(loan.approved_by,'fleet.custody.approve',loan.source_company_id,loan.source_branch_id)
       AND erp_private.fleet_reviewer_current(loan.approved_by,'fleet.custody.approve',loan.destination_company_id,loan.destination_branch_id)))$b$),
 ('public.t06_fleet_command(uuid,bigint,text,jsonb)',
  $a$IF loan.id IS NOT NULL OR (c.id IS NOT NULL AND (c.status<>'active' OR from_time<=lower(c.committed_during)))$a$,
  $b$IF loan.id IS NOT NULL OR (c.id IS NOT NULL AND (c.kind<>'custody' OR c.status<>'active' OR from_time<=lower(c.committed_during)
       OR EXISTS(SELECT 1 FROM erp_private.fleet_ops_owned_commitments own WHERE own.commitment_id=c.id)))
     OR (c.id IS NULL AND EXISTS(SELECT 1 FROM erp_private.fleet_commitments s WHERE s.asset_id=a.id AND s.status='active'))$b$),
 ('public.t06_fleet_command(uuid,bigint,text,jsonb)',
  $a$IF c.id IS NOT NULL AND revision IS DISTINCT FROM c.revision$a$,
  $b$IF c.id IS NOT NULL AND p_action IN ('checkout','dispatch','confirm','transfer','request-loan')
    AND ROW(c.company_id,c.branch_id) IS DISTINCT FROM ROW(current_scope.company_id,current_scope.branch_id)
  THEN RAISE EXCEPTION 'The operating scope has changed' USING ERRCODE='PT409'; END IF;
  IF c.id IS NOT NULL AND revision IS DISTINCT FROM c.revision$b$),
 ('public.t06_fleet_custody_workspace(bigint,bigint)',
  $a$'status',CASE WHEN l.approved_at IS NULL THEN 'pending' ELSE 'approved' END$a$,
  $b$'status',CASE WHEN l.approved_at IS NULL THEN 'pending' ELSE 'approved' END,
    'can_review',l.requested_by<>public.current_user_profile_id() AND l.approved_at IS NULL
      AND erp_private.t05_scope(CASE WHEN l.source_company_id=l.destination_company_id THEN 'fleet.custody.approve' ELSE 'integrated.custody.transfer' END,l.source_company_id,l.source_branch_id)
      AND erp_private.t05_scope(CASE WHEN l.source_company_id=l.destination_company_id THEN 'fleet.custody.approve' ELSE 'integrated.custody.transfer' END,l.destination_company_id,l.destination_branch_id)$b$),
 ('erp_private.t06_credential_current(text,bigint,bigint,bigint,date,date)',
  $a$WHERE k.status='active' AND k.issue_date<=p_from AND k.expiry_date>=p_until AND files.verified$a$,
  $b$WHERE k.status='active' AND k.issue_date<=p_from AND k.expiry_date>=p_until AND files.verified
    AND (d.issue_date IS NULL OR d.issue_date<=p_from) AND (d.expiry_date IS NULL OR d.expiry_date>=p_until)$b$),
 ('erp_private.t06_write_event(bigint,text,timestamptz,text,jsonb,boolean)',
  $a$WHERE d.id=doc AND d.deleted_at IS NULL AND NOT d.is_archived AND d.status='active'$a$,
  $b$WHERE d.id=doc AND d.deleted_at IS NULL AND NOT d.is_archived AND d.status='active'
      AND (d.expiry_date IS NULL OR d.expiry_date>=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date)
      AND (d.issue_date IS NULL OR d.issue_date<=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date)$b$),
 ('erp_private.t07_record_evidence(bigint,bigint,text,jsonb)',
  $a$WHERE d.id=d_id AND d.status='active' AND d.deleted_at IS NULL AND NOT d.is_archived$a$,
  $b$WHERE d.id=d_id AND d.status='active' AND d.deleted_at IS NULL AND NOT d.is_archived
      AND (d.expiry_date IS NULL OR d.expiry_date>=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date)
      AND (d.issue_date IS NULL OR d.issue_date<=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date)$b$),
 ('erp_private.t07_evidence_is_current(bigint)',
  $a$WHERE e.id=p_evidence$a$,
  $b$WHERE e.id=p_evidence
   AND (d.expiry_date IS NULL OR d.expiry_date>=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date)
   AND (d.issue_date IS NULL OR d.issue_date<=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date)$b$),
 ('public.t07_fleet_operation(uuid,bigint,text,jsonb)',
  $a$'usage'])$a$,$b$'usage','terms'])$b$),
 ('public.t07_fleet_operation(uuid,bigint,text,jsonb)',
  $a$OR NOT erp_private.t02_has_scope(cap,company,branch)$a$,
  $b$OR NOT erp_private.t02_has_scope(cap,company,branch)
    OR (p_action='extend-rental' AND NOT (
      erp_private.t02_has_scope('fleet.operations.commercial',company,branch)
      AND erp_private.t02_has_scope('fleet.availability.plan',company,branch)))
    OR (p_action='approve-handover' AND NOT erp_private.t02_has_scope('fleet.custody.approve',company,branch))$b$),
 ('public.t07_fleet_operation(uuid,bigint,text,jsonb)',
  $a$OR actor=a.planned_by OR a.handover_approved_by IS NOT NULL$a$,
  $b$OR actor IN(a.planned_by,o.raised_by) OR a.handover_approved_by IS NOT NULL$b$),
 ('public.t07_fleet_operation(uuid,bigint,text,jsonb)',
  $a$IF paper.id IS NULL OR paper.pdf_bytes IS NULL$a$,
  $b$PERFORM 1 FROM erp_private.fleet_operation_evidence e
       JOIN public.dms_documents d ON d.id=e.document_id
       JOIN public.dms_document_versions v ON v.id=e.version_id
       JOIN public.dms_document_files f ON f.id=e.file_id
       JOIN public.dms_document_links l ON l.document_id=d.id AND l.entity_type='fleet_asset'
          AND l.entity_id=a.asset_id AND l.deleted_at IS NULL
       WHERE e.assignment_id=a.id AND e.purpose='pre-trip'
       ORDER BY e.id DESC LIMIT 1 FOR SHARE OF d,v,f,l;
     IF paper.id IS NULL OR paper.pdf_bytes IS NULL$b$),
 ('public.t07_fleet_operation(uuid,bigint,text,jsonb)',
  $a$IF o.status NOT IN('authorized','active','review') OR a.state<>'planned'$a$,
  $b$IF o.authorized_by IS NULL OR o.authorized_by=o.raised_by
      OR NOT erp_private.fleet_reviewer_current(o.authorized_by,'fleet.operations.approve',o.company_id,o.branch_id)
      OR (o.kind='rental' AND a.handover_approved_by IS NOT NULL AND (
        a.handover_approved_by IN(a.planned_by,o.raised_by)
        OR NOT erp_private.fleet_reviewer_current(a.handover_approved_by,'fleet.operations.approve',o.company_id,o.branch_id)
        OR NOT erp_private.fleet_reviewer_current(a.handover_approved_by,'fleet.custody.approve',o.company_id,o.branch_id)))
    THEN RAISE EXCEPTION 'Review current independent operation and handover authority' USING ERRCODE='PT409'; END IF;
    IF o.status NOT IN('authorized','active','review') OR a.state<>'planned'$b$),
 ('erp_private.t07_rental_action(bigint,text,jsonb,text)',
  $a$IF a.state<>'active' OR actor=a.planned_by OR new_due IS NULL$a$,
  $b$IF a.state<>'active' OR actor IN(a.planned_by,o.raised_by) OR new_due IS NULL$b$),
 ('erp_private.t07_rental_action(bigint,text,jsonb,text)',
  $a$INSERT INTO erp_private.fleet_rental_extensions(assignment_id,previous_return,new_return,evidence_id,approved_by)
   VALUES(a.id,c.planned_return,new_due,proof,actor)$a$,
  $b$INSERT INTO erp_private.fleet_rental_extensions(assignment_id,previous_return,new_return,evidence_id,approved_by,terms_id)
   VALUES(a.id,c.planned_return,new_due,proof,actor,
      erp_private.fleet_extension_terms(o.id,(p_data->>'terms')::bigint,c.planned_return,new_due))$b$)
 ) patches LOOP
   ddl:=pg_get_functiondef(signature::regprocedure);
   IF (length(ddl)-length(replace(ddl,anchor,'')))/length(anchor)<>1 THEN
     RAISE EXCEPTION 'Unexpected Fleet approval boundary in % near %',signature,left(anchor,48);
   END IF;
   EXECUTE replace(ddl,anchor,replacement);
 END LOOP;
END;
$migration$;
COMMIT;
