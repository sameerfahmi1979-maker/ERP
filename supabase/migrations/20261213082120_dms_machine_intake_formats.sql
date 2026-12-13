BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the same exact MIME set at duplicate preflight, effect reservation and
-- retained reconciliation. Preserve the installed guards, leases and ACLs.
DO $formats$
DECLARE
  step record;
  original text;
  revised text;
  allowed constant text := $list$IN ('application/pdf', 'image/jpeg', 'image/png',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain', 'text/markdown')$list$;
BEGIN
  FOR step IN SELECT * FROM (VALUES
    ('public.dms_agent_queue_begin_effect(text,bigint,bigint,text,bigint,bigint,bigint,jsonb)'::regprocedure,
      $a$p_effect->>'mime' $a$, $a$IN ('application/pdf', 'image/jpeg', 'image/png')$a$),
    ('erp_private.dms_four_prepare_intake_upload(bigint,bigint,text,bigint,bigint,bigint,jsonb)'::regprocedure,
      $a$AND mime $a$, $a$IN ('application/pdf', 'image/jpeg', 'image/png')$a$),
    ('public.dms_four_reconcile_retained(bigint,bigint,text,bigint,uuid,uuid)'::regprocedure,
      $a$AND s.mime_type $a$, $a$IN ('application/pdf','image/jpeg','image/png')$a$)
  ) AS edits(target, predicate, prior_list)
  LOOP
    original := pg_get_functiondef(step.target);
    IF array_length(string_to_array(original, step.predicate || step.prior_list), 1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unreviewed intake MIME predicate in %', step.target;
    END IF;
    revised := replace(original, step.predicate || step.prior_list, step.predicate || allowed);
    EXECUTE revised;
    IF pg_get_functiondef(step.target) IS DISTINCT FROM revised THEN
      RAISE EXCEPTION 'Unexpected change to intake function %', step.target;
    END IF;
  END LOOP;
END $formats$;
COMMIT;
