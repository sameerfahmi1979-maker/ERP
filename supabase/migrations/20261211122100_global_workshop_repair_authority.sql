BEGIN;

-- An ordinary, scoped plan is the initial estimate decision. Only a material
-- amendment / overrun needs a second decision. Scheduling is non-commercial.
ALTER TABLE erp_private.t10_job_cycles
 ADD COLUMN repair_scope_revision integer NOT NULL DEFAULT 1 CHECK (repair_scope_revision>0),
 ADD COLUMN repair_amended boolean NOT NULL DEFAULT false;
ALTER TABLE erp_private.t12_outside_orders ADD COLUMN repair_scope_revision integer;

CREATE TABLE erp_private.t21_repair_authorizations (
 job_id bigint NOT NULL REFERENCES erp_private.t10_job_cycles(id),
 scope_revision integer NOT NULL,
 -- Zero denotes the plan. A cost variance is bound to one QC submission.
 qc_revision integer NOT NULL CHECK(qc_revision>=0),
 source_revision integer NOT NULL,
 approved_aed numeric(14,2) NOT NULL CHECK(approved_aed>=0),
 approved_by bigint NOT NULL REFERENCES public.user_profiles(id),
 approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 reason text NOT NULL,
 operation_id uuid NOT NULL,
 PRIMARY KEY(job_id,scope_revision,qc_revision),
 UNIQUE(approved_by,operation_id)
);
ALTER TABLE erp_private.t21_repair_authorizations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.t21_repair_authorizations FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.t21_pending_repair(j erp_private.t10_job_cycles)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT CASE
 WHEN j.state='planned' AND j.repair_amended AND NOT EXISTS (
  SELECT 1 FROM erp_private.t21_repair_authorizations a WHERE a.job_id=j.id AND a.scope_revision=j.repair_scope_revision
   AND a.qc_revision=0 AND a.approved_aed=j.estimate_aed) THEN 'estimate'
 WHEN j.state='qc' AND j.actual_cost_aed>j.estimate_aed AND NOT EXISTS (
  SELECT 1 FROM erp_private.t21_repair_authorizations a WHERE a.job_id=j.id AND a.scope_revision=j.repair_scope_revision
   AND a.qc_revision=j.revision AND a.approved_aed=j.actual_cost_aed) THEN 'overrun'
 END;
$$;

CREATE FUNCTION erp_private.t21_repair_independent(j erp_private.t10_job_cycles,actor bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT actor IS NOT NULL AND actor IS DISTINCT FROM j.submitted_by
  AND NOT erp_private.t12_is_subject(actor,j.assigned_employee_id)
  AND NOT EXISTS (SELECT 1 FROM erp_private.t12_labour_assignments a
    WHERE a.job_id=j.id AND erp_private.t12_is_subject(actor,a.employee_id))
  AND NOT EXISTS (SELECT 1 FROM erp_private.t10_job_events e WHERE e.job_cycle_id=j.id
    AND e.actor_id=actor AND e.operation IN('start','submit-qc'))
  AND NOT EXISTS (SELECT 1 FROM erp_private.t12_outside_orders o JOIN erp_private.t12_outside_events e
    ON e.outside_id=o.id WHERE o.job_cycle_id=j.id AND e.action IN('dispatch','complete','return') AND e.actor_id=actor);
$$;

CREATE FUNCTION erp_private.t21_can_authorize(j erp_private.t10_job_cycles,actor bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT erp_private.t21_repair_independent(j,actor) AND NOT EXISTS (
  SELECT 1 FROM erp_private.t10_job_events e WHERE e.job_cycle_id=j.id AND e.operation='plan'
   AND e.revision>=j.repair_scope_revision AND e.actor_id=actor);
$$;

CREATE FUNCTION public.t21_authorize_repair(p_operation uuid,p_asset bigint,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j erp_private.t10_job_cycles; f erp_private.t10_assessments; actor bigint:=public.current_user_profile_id();
 digest text; receipt jsonb; note text; pending text;
BEGIN
 IF p_action IS DISTINCT FROM 'authorize-repair' OR p_operation IS NULL OR NOT erp_private.t05_fields(p_data,
   ARRAY['assessment','job','revision','reason']) THEN
  RAISE EXCEPTION 'Use the current repair decision' USING ERRCODE='22023';
 END IF;
 note:=erp_private.t10_text(p_data,'reason',1000);
 PERFORM 1 FROM erp_private.fleet_assets WHERE id=p_asset FOR UPDATE;
 SELECT * INTO f FROM erp_private.t10_assessments WHERE asset_id=p_asset AND id=(p_data->>'assessment')::bigint FOR UPDATE;
 IF actor IS NULL OR f.id IS NULL OR NOT erp_private.t02_has_scope('workshop.jobs.manage',f.company_id,f.branch_id) THEN
  RAISE EXCEPTION 'Repair authorization unavailable in this scope' USING ERRCODE='42501';
 END IF;
 SELECT * INTO j FROM erp_private.t10_job_cycles WHERE assessment_id=f.id ORDER BY cycle DESC LIMIT 1 FOR UPDATE;
 digest:=erp_private.t02_digest(jsonb_build_array(p_asset,p_action,p_data));
 receipt:=erp_private.t02_replay('workshop-t21',p_operation,digest);
 IF receipt IS NOT NULL THEN RETURN receipt; END IF;
 pending:=erp_private.t21_pending_repair(j);
 IF pending IS NULL OR j.id IS DISTINCT FROM (p_data->>'job')::bigint OR j.revision IS DISTINCT FROM (p_data->>'revision')::integer
   OR NOT erp_private.t21_can_authorize(j,actor)
   OR NOT EXISTS(SELECT 1 FROM erp_private.fleet_asset_holds WHERE id=j.hold_id AND asset_id=p_asset AND kind='workshop' AND released_at IS NULL) THEN
  RAISE EXCEPTION 'An independent manager must review the current repair amount' USING ERRCODE='PT409';
 END IF;
 INSERT INTO erp_private.t21_repair_authorizations(job_id,scope_revision,qc_revision,source_revision,approved_aed,approved_by,reason,operation_id)
 VALUES(j.id,j.repair_scope_revision,CASE WHEN pending='overrun' THEN j.revision ELSE 0 END,j.revision,
  CASE WHEN pending='overrun' THEN j.actual_cost_aed ELSE j.estimate_aed END,actor,note,p_operation);
 RETURN erp_private.t02_save_receipt('workshop-t21',p_operation,digest,
  jsonb_build_object('assessment',f.id,'job',j.id,'cycle',j.cycle,'state',j.state,'authorized',pending,'revision',j.revision));
END $$;

CREATE FUNCTION erp_private.t21_repair_guard() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF NEW.state='planned' AND ROW(NEW.estimate_aed,NEW.assigned_employee_id,NEW.scope_of_work)
   IS DISTINCT FROM ROW(OLD.estimate_aed,OLD.assigned_employee_id,OLD.scope_of_work) THEN
  NEW.repair_scope_revision:=NEW.revision;
  NEW.repair_amended:=OLD.state='planned' AND (OLD.repair_amended OR NEW.estimate_aed>OLD.estimate_aed
   OR ROW(NEW.assigned_employee_id,NEW.scope_of_work) IS DISTINCT FROM ROW(OLD.assigned_employee_id,OLD.scope_of_work));
 END IF;
 IF (OLD.state='planned' AND NEW.state='in-progress') OR NEW.state='closed' THEN
  IF erp_private.t21_pending_repair(OLD) IS NOT NULL THEN
   RAISE EXCEPTION 'Authorize the revised estimate or actual repair overrun first' USING ERRCODE='PT409';
  END IF;
 END IF;
 IF NEW.state='qc' AND NEW.actual_cost_aed<(SELECT coalesce(sum(o.actual_aed),0) FROM erp_private.t12_outside_orders o
    WHERE o.job_cycle_id=NEW.id AND o.state='returned') THEN
  RAISE EXCEPTION 'Include the full returned supplier cost in the repair total' USING ERRCODE='PT409';
 END IF;
 IF OLD.state='qc' AND NEW.state IN('in-progress','closed') AND NOT erp_private.t21_repair_independent(OLD,NEW.qc_by) THEN
  RAISE EXCEPTION 'An independent reviewer must inspect the completed work' USING ERRCODE='PT409';
 END IF;
 IF NEW.state='closed' THEN
  IF OLD.state<>'qc' OR OLD.submitted_by IS NULL OR OLD.actual_cost_aed IS NULL OR OLD.estimate_aed IS NULL
    OR num_nonnulls(NEW.return_document_id,NEW.return_version_id,NEW.return_file_id,NEW.qc_by,NEW.qc_notes)<>5 THEN
   RAISE EXCEPTION 'A completed independent inspection and signed return are required' USING ERRCODE='PT409';
  END IF;
  IF EXISTS (SELECT 1 FROM erp_private.t12_outside_orders o WHERE o.job_cycle_id=NEW.id AND o.state='returned'
    AND o.actual_aed>o.estimate_aed AND o.variance_by IS NULL) THEN
   RAISE EXCEPTION 'Obtain purchasing approval for the outside cost variance before release' USING ERRCODE='PT409';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER t21_repair_guard BEFORE UPDATE OF state ON erp_private.t10_job_cycles
 FOR EACH ROW EXECUTE FUNCTION erp_private.t21_repair_guard();

-- T12 already holds asset, assessment and job locks. A changed quote is a new
-- order, never an in-place rewrite of a supplier decision or its signed proof.
CREATE FUNCTION erp_private.t21_outside_guard() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE j erp_private.t10_job_cycles;
BEGIN
 SELECT * INTO j FROM erp_private.t10_job_cycles WHERE id=NEW.job_cycle_id FOR SHARE;
 IF TG_OP='INSERT' THEN
  NEW.repair_scope_revision:=j.repair_scope_revision;
 ELSIF ROW(NEW.job_cycle_id,NEW.asset_id,NEW.company_id,NEW.branch_id,NEW.supplier_id,NEW.reference,
    NEW.comparison_ref,NEW.estimate_aed,NEW.promised_return,NEW.repair_scope_revision,NEW.prepared_policy_id)
  IS DISTINCT FROM ROW(OLD.job_cycle_id,OLD.asset_id,OLD.company_id,OLD.branch_id,OLD.supplier_id,OLD.reference,
    OLD.comparison_ref,OLD.estimate_aed,OLD.promised_return,OLD.repair_scope_revision,OLD.prepared_policy_id) THEN
  RAISE EXCEPTION 'Cancel and replace changed supplier work' USING ERRCODE='PT409';
 END IF;
 IF NEW.state IN('approved','with-vendor') AND NEW.state IS DISTINCT FROM OLD.state THEN
  IF NEW.repair_scope_revision IS DISTINCT FROM j.repair_scope_revision
    OR NEW.approved_policy_id IS DISTINCT FROM NEW.prepared_policy_id
    OR erp_private.t21_pending_repair(j) IS NOT NULL THEN
   RAISE EXCEPTION 'Check the repair authorization and replace stale supplier work before proceeding' USING ERRCODE='PT409';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER t21_outside_guard BEFORE INSERT OR UPDATE ON erp_private.t12_outside_orders
 FOR EACH ROW EXECUTE FUNCTION erp_private.t21_outside_guard();

-- Keep existing scoped projections, including any installed printing controls.
-- Abort on definition drift rather than silently replacing unrelated readers.
DO $patch$
DECLARE original text; revised text;
BEGIN
 original:=pg_get_functiondef('public.t10_workshop_workspace(bigint,bigint)'::regprocedure);
 revised:=replace(original,$old$'independent_qc',j.submitted_by IS DISTINCT FROM public.current_user_profile_id(),$old$,
  $new$'independent_qc',erp_private.t21_repair_independent(j,public.current_user_profile_id()),
   'repair_review',CASE WHEN rights.manage OR rights.release THEN erp_private.t21_pending_repair(j) END,
   'can_authorize_repair',rights.manage AND erp_private.t21_pending_repair(j) IS NOT NULL
     AND erp_private.t21_can_authorize(j,public.current_user_profile_id()),
   'outside_variance_pending',(rights.manage OR rights.release) AND EXISTS (
     SELECT 1 FROM erp_private.t12_outside_orders o WHERE o.job_cycle_id=j.id AND o.state='returned'
      AND o.actual_aed>o.estimate_aed AND o.variance_by IS NULL),$new$);
 IF revised=original THEN RAISE EXCEPTION 'Unexpected Workshop workspace definition'; END IF;
 EXECUTE revised;
 original:=pg_get_functiondef('public.t12_outside_workspace(bigint)'::regprocedure);
 revised:=replace(original,$old$'can_approve',approval AND o.state='prepared' AND actor<>o.prepared_by,$old$,
  $new$'scope_stale',o.state IN('prepared','approved') AND o.repair_scope_revision IS DISTINCT FROM job.repair_scope_revision,
  'can_approve',approval AND o.state='prepared' AND actor<>o.prepared_by AND o.repair_scope_revision IS NOT DISTINCT FROM job.repair_scope_revision
   AND erp_private.t21_pending_repair(job) IS NULL,$new$);
 IF revised=original THEN RAISE EXCEPTION 'Unexpected outside Workshop workspace definition'; END IF;
 EXECUTE revised;
END $patch$;

REVOKE ALL ON FUNCTION erp_private.t21_pending_repair(erp_private.t10_job_cycles),
 erp_private.t21_repair_independent(erp_private.t10_job_cycles,bigint),
 erp_private.t21_can_authorize(erp_private.t10_job_cycles,bigint),
 erp_private.t21_repair_guard(),erp_private.t21_outside_guard(),
 public.t21_authorize_repair(uuid,bigint,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.t21_authorize_repair(uuid,bigint,text,jsonb) TO authenticated;
COMMIT;
