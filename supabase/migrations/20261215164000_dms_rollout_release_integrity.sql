-- R4 rollout only. Keep normal Graph paging, all scheduled worker and
-- historical provider gates, release owner checks and existing ACLs intact.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- A retained report can cover several checks. A single repeated digest
-- cannot attest the entire pack, including the separate rollback artifact.
-- These are integrity checks. The deployment owner must still authenticate
-- the retained files and verify each finding before binding their hashes.
CREATE FUNCTION erp_private.dms_rollout_receipts_valid(p jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $fn$
  SELECT CASE WHEN jsonb_typeof(p) IS DISTINCT FROM 'object' THEN false ELSE (
    SELECT count(*)=28 AND count(DISTINCT value)>1
      AND bool_and(key ~ '^(A(0[1-9]|1[0-9]|2[01])|R0[1-5]|B01-isolated|rollback)$'
        AND jsonb_typeof(value)='string'
        AND (value #>> '{}') ~ '^[0-9a-f]{64}$'
        AND (value #>> '{}') <> repeat(left(value #>> '{}',1),64))
    FROM jsonb_each(p)
  ) END
$fn$;

-- Recheck previously bound rows as well as future ones. A receipt column
-- alone never establishes that the deployment owner made this exact bind.
CREATE FUNCTION erp_private.dms_rollout_release_bound(a erp_private.dms_continuous_rollouts)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $fn$
  SELECT erp_private.dms_rollout_receipts_valid(a.release_receipts) IS TRUE AND EXISTS (
    SELECT FROM public.audit_log e
    WHERE e.action='dms.continuous.release_bound' AND e.entity_type='dms_r3_batches'
      AND e.entity_id=a.batch_id::text AND e.details->'receipts'=a.release_receipts
      AND e.details->'controls'=a.controls AND e.details->>'sourceManifest'=a.manifest_sha256
      AND e.details->>'registration'=a.registration_sha256
  )
$fn$;

REVOKE ALL ON FUNCTION erp_private.dms_rollout_receipts_valid(jsonb),
  erp_private.dms_rollout_release_bound(erp_private.dms_continuous_rollouts)
  FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE body text; anchor text; stop_at text;
BEGIN
  body:=replace(pg_get_functiondef('erp_private.dms_rollout_bind_release(uuid,text,text,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'');
  anchor:=$q$OR jsonb_typeof(p_receipts) IS DISTINCT FROM 'object'$q$;
  stop_at:=$q$THEN RAISE EXCEPTION 'Unverified rollout binding or missing release evidence'$q$;
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2
    OR array_length(string_to_array(body,stop_at),1) IS DISTINCT FROM 2
    OR strpos(body,stop_at)<=strpos(body,anchor)
    OR strpos(body,$q$current_user<>'postgres' OR session_user<>'postgres' OR auth.uid() IS NOT NULL$q$)=0
  THEN RAISE EXCEPTION 'Reconcile rollout release owner and receipt checks'; END IF;
  EXECUTE overlay(body placing E'OR erp_private.dms_rollout_receipts_valid(p_receipts) IS NOT TRUE\n  '
    from strpos(body,anchor) for strpos(body,stop_at)-strpos(body,anchor));

  body:=pg_get_functiondef('erp_private.dms_rollout_evaluate(uuid)'::regprocedure);
  anchor:='PERFORM erp_private.dms_r3_check_cursor(root,prior_cursor);';
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reconcile rollout cursor validation';
  END IF;
  -- Leave the opaque token and all ordinary page commits untouched.
  -- Use the same key normalization as the scoped Graph cursor validator.
  body:=replace(body,anchor,anchor||$q$
    IF EXISTS (
      SELECT FROM unnest(string_to_array(split_part(prior_cursor,'?',2),'&')) AS part(param)
      WHERE replace(lower(split_part(param,'=',1)),'%24','$') IN ('$skiptoken','skiptoken')
    ) THEN RETURN 'source_cursor'; END IF;$q$);
  anchor:=$q$IF a.release_receipts IS NULL THEN RETURN 'release_evidence'; END IF;$q$;
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reconcile rollout evidence check';
  END IF;
  EXECUTE replace(body,anchor,$q$IF erp_private.dms_rollout_release_bound(a) IS NOT TRUE THEN RETURN 'release_evidence'; END IF;$q$);

  body:=pg_get_functiondef('erp_private.dms_rollout_status(uuid)'::regprocedure);
  anchor:=$q$'releaseBound',a.release_receipts IS NOT NULL$q$;
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reconcile rollout status';
  END IF;
  EXECUTE replace(body,anchor,$q$'releaseBound',erp_private.dms_rollout_release_bound(a)$q$);
END $patch$;
COMMIT;
