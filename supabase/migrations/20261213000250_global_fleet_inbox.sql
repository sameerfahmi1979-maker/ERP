BEGIN;
SET LOCAL lock_timeout = '5s';

-- Navigation only. Never accept an actor, company or branch from the caller.
-- Native T06 and T07 procedures retain all decision, evidence, LPO and replay checks.
CREATE FUNCTION public.global_fleet_inbox()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor bigint := public.current_user_profile_id();
BEGIN
  IF actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE
      OR erp_private.business_principal_is_active() IS NOT TRUE THEN
    RAISE EXCEPTION 'Fleet reviews unavailable' USING ERRCODE = '42501';
  END IF;

  RETURN (
    WITH grants AS MATERIALIZED (
      -- Group by assignment, never by user or company. T05/T06/T07 below also
      -- check the active business scope of each actual record.
      SELECT u.owner_company_id AS company, u.branch_id AS branch, array_agg(p.permission_code::text) AS codes
      FROM public.user_roles u
      JOIN public.roles r ON r.id=u.role_id AND r.is_active
      JOIN public.role_permissions rp ON rp.role_id=r.id
      JOIN public.permissions p ON p.id=rp.permission_id AND p.is_active
      WHERE u.user_profile_id=actor AND u.is_active AND u.owner_company_id IS NOT NULL
        AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
        AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
          WHERE v.assignment_id=u.id AND v.valid_until<=statement_timestamp())
      GROUP BY u.id,u.owner_company_id,u.branch_id
    ), orders AS MATERIALIZED (
      SELECT o.id,o.order_no,o.revision,o.kind,o.status,o.raised_by,o.company_id,o.branch_id,o.authorized_at
      FROM erp_private.fleet_operation_orders o
      WHERE (o.status='requested' OR (o.kind='rental' AND o.status<>'cancelled'))
        AND EXISTS (SELECT FROM grants g WHERE g.company=o.company_id AND (g.branch IS NULL OR g.branch=o.branch_id)
          AND g.codes @> ARRAY['fleet.operations.view','fleet.operations.approve'])
        AND erp_private.t07_ops_readable(o.company_id,o.branch_id)
        AND erp_private.t05_scope('fleet.operations.approve',o.company_id,o.branch_id)
    ), commercial AS MATERIALIZED (
      SELECT * FROM orders o WHERE o.kind='rental' AND o.authorized_at IS NOT NULL
        AND EXISTS (SELECT FROM grants g WHERE g.company=o.company_id AND (g.branch IS NULL OR g.branch=o.branch_id)
          AND g.codes @> ARRAY['fleet.operations.view','fleet.operations.approve','fleet.operations.commercial'])
        AND erp_private.t05_scope('fleet.operations.commercial',o.company_id,o.branch_id)
    ), reviews(kind,parent,item,revision,reference) AS (
      SELECT o.kind,o.id,o.id,o.revision,o.order_no FROM orders o
      WHERE o.status='requested' AND o.raised_by<>actor
        AND (o.kind='rental' OR EXISTS (SELECT FROM erp_private.fleet_trip_legs l WHERE l.order_id=o.id))
      UNION ALL
      SELECT 'handover',o.id,a.id,o.revision,o.order_no FROM orders o
      JOIN erp_private.fleet_operation_assignments a ON a.order_id=o.id
      WHERE o.kind='rental' AND o.status IN ('authorized','active','review')
        AND actor NOT IN (a.planned_by,o.raised_by) AND a.handover_approved_by IS NULL
        AND a.state='planned' AND upper(a.planned_period)>statement_timestamp()
        AND EXISTS (SELECT FROM grants g WHERE g.company=o.company_id AND (g.branch IS NULL OR g.branch=o.branch_id)
          AND g.codes @> ARRAY['fleet.operations.view','fleet.operations.approve','fleet.custody.approve'])
        AND erp_private.t05_scope('fleet.custody.approve',o.company_id,o.branch_id)
      UNION ALL
      SELECT 'terms',o.id,t.id,o.revision,o.order_no FROM commercial o
      JOIN erp_private.fleet_rental_terms t ON t.order_id=o.id
      JOIN erp_private.fleet_operation_evidence e ON e.id=t.agreement_evidence_id
      WHERE t.approved_at IS NULL AND t.prepared_by<>actor
        AND erp_private.document_permission(e.document_id,'dms.documents.preview')
        AND erp_private.t07_evidence_is_current(e.id)
      UNION ALL
      SELECT 'statement',o.id,s.id,o.revision,o.order_no FROM commercial o
      JOIN erp_private.fleet_rental_statements s ON s.order_id=o.id
      JOIN erp_private.fleet_rental_terms t ON t.id=s.terms_id AND t.order_id=o.id AND t.approved_at IS NOT NULL
      JOIN erp_private.fleet_operation_evidence e ON e.id=t.agreement_evidence_id
      WHERE s.approved_at IS NULL AND s.prepared_by<>actor
        AND erp_private.document_permission(e.document_id,'dms.documents.preview')
        AND erp_private.t07_evidence_is_current(e.id)
        AND NOT EXISTS (SELECT FROM erp_private.fleet_rental_statements other
          WHERE other.supersedes_id=s.supersedes_id AND other.approved_at IS NOT NULL)
      UNION ALL
      SELECT 'loan',l.asset_id,l.id,coalesce(l.source_revision,0),a.asset_no
      FROM erp_private.fleet_loan_approvals l JOIN erp_private.fleet_assets a ON a.id=l.asset_id
      JOIN LATERAL erp_private.t06_operation_scope(l.asset_id) op
        ON op.company_id=l.source_company_id AND op.branch_id=l.source_branch_id
      WHERE l.approved_at IS NULL AND l.used_by_commitment IS NULL AND l.requested_by<>actor
        AND l.planned_return>statement_timestamp()
        AND ((l.source_commitment_id IS NULL AND NOT EXISTS (
          SELECT FROM erp_private.fleet_commitments c WHERE c.asset_id=l.asset_id AND c.status='active'))
          OR EXISTS (SELECT FROM erp_private.fleet_commitments c WHERE c.asset_id=l.asset_id
            AND c.id=l.source_commitment_id AND c.revision=l.source_revision AND c.status='active' AND c.kind='custody'))
        AND EXISTS (SELECT FROM grants g WHERE g.company=l.source_company_id AND (g.branch IS NULL OR g.branch=l.source_branch_id)
          AND g.codes @> ARRAY['fleet.assets.view',CASE WHEN l.source_company_id=l.destination_company_id
            THEN 'fleet.custody.approve' ELSE 'integrated.custody.transfer' END])
        -- Mirror T06's durable company-wide transfer rule without taking its write locks.
        AND (l.source_company_id=l.destination_company_id OR NOT EXISTS (
          SELECT FROM public.owner_companies c WHERE c.status='active' AND NOT EXISTS (
            SELECT FROM grants g WHERE g.company=c.id AND g.branch IS NULL AND 'integrated.custody.transfer'=ANY(g.codes))))
        -- Require the exact actionable loan in the native visible window. This
        -- includes both endpoint checks and prevents links into truncated history.
        AND EXISTS (SELECT FROM jsonb_array_elements(public.t06_fleet_custody_workspace(l.asset_id,NULL)->'loans') loan
          WHERE loan->>'id'=l.id::text AND loan->>'can_review'='true')
    )
    SELECT coalesce(jsonb_agg(page ORDER BY page.kind,page.item),'[]'::jsonb)
    FROM (SELECT * FROM reviews ORDER BY kind,item LIMIT 501) page
  );
END;
$$;
REVOKE ALL ON FUNCTION public.global_fleet_inbox() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_fleet_inbox() TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
