BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The service renderer stages one immutable artifact per completed email run.
-- Browser principals can neither replace bytes nor declare provider acceptance.
CREATE TABLE erp_private.report_email_release (
  run_id bigint PRIMARY KEY REFERENCES public.erp_report_runs(id),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text)<=4200000),
  request_id uuid UNIQUE REFERENCES erp_private.global_approval_requests(request_id),
  delivery_log_id bigint UNIQUE REFERENCES public.erp_report_delivery_logs(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE erp_private.report_email_release ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.report_email_release FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.global_report_mail_stage(p_run bigint,p_actor bigint,p_digest text,p_payload jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
BEGIN
  IF NOT EXISTS (SELECT FROM public.erp_report_runs r WHERE r.id=p_run AND r.run_by=p_actor
    AND r.run_status='success' AND r.output_format='email' AND r.sensitive_profile='normal'
    AND cardinality(r.owner_company_ids)=1 AND r.completed_at IS NOT NULL FOR SHARE)
    OR (p_payload->>'runId')::bigint IS DISTINCT FROM p_run THEN RETURN false; END IF;
  INSERT INTO erp_private.report_email_release(run_id,digest,payload)
    VALUES(p_run,p_digest,p_payload) ON CONFLICT (run_id) DO NOTHING;
  RETURN EXISTS(SELECT FROM erp_private.report_email_release
    WHERE run_id=p_run AND digest=p_digest AND payload=p_payload);
END $fn$;
REVOKE ALL ON FUNCTION public.global_report_mail_stage(bigint,bigint,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.global_report_mail_stage(bigint,bigint,text,jsonb) TO service_role;

-- Keep the bytes off the authenticated Data API. The server adapter repeats
-- a scoped report run for the reader before exposing the reviewed artifact.
CREATE FUNCTION public.global_report_mail_payload(p_run bigint,p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $fn$
  SELECT payload FROM erp_private.report_email_release WHERE run_id=p_run AND digest=p_digest
$fn$;
REVOKE ALL ON FUNCTION public.global_report_mail_payload(bigint,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.global_report_mail_payload(bigint,text) TO service_role;

-- A provider acceptance is a native receipt, never an assertion of inbox delivery.
CREATE FUNCTION public.global_report_mail_record(p_run bigint,p_operation uuid,p_accepted boolean,p_provider text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE m erp_private.report_email_release; actor bigint; log_id bigint;
BEGIN
  SELECT * INTO m FROM erp_private.report_email_release WHERE run_id=p_run FOR UPDATE;
  IF NOT FOUND OR m.delivery_log_id IS NOT NULL THEN RETURN false; END IF;
  SELECT reserved_by INTO actor FROM erp_private.global_approval_requests
    WHERE request_id=m.request_id AND operation_id=p_operation AND state='executing'
      AND action='reports.email.send' AND digest=m.digest FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.erp_report_delivery_logs(run_id,delivery_type,recipient_to,recipient_cc,recipient_bcc,
    subject,attachment_filename,attachment_size_bytes,provider,delivery_status,success,sent_at,created_by)
  VALUES(p_run,'email',ARRAY(SELECT jsonb_array_elements_text(m.payload->'to')),
    ARRAY(SELECT jsonb_array_elements_text(m.payload->'cc')),ARRAY(SELECT jsonb_array_elements_text(m.payload->'bcc')),
    m.payload->>'subject',m.payload#>>'{attachment,filename}',(m.payload#>>'{attachment,sizeBytes}')::bigint,p_provider,
    CASE WHEN p_accepted THEN 'provider_accepted' ELSE 'delivery_unknown' END,p_accepted,
    CASE WHEN p_accepted THEN clock_timestamp() END,actor) RETURNING id INTO log_id;
  UPDATE erp_private.report_email_release SET delivery_log_id=log_id WHERE run_id=p_run;
  RETURN true;
END $fn$;
REVOKE ALL ON FUNCTION public.global_report_mail_record(bigint,uuid,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.global_report_mail_record(bigint,uuid,boolean,text) TO service_role;

CREATE FUNCTION erp_private.global_report_mail_step(p_run bigint,p_digest text,p_command jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE
  actor bigint := public.current_user_profile_id();
  kind text := p_command->>'kind';
  m erp_private.report_email_release; r public.erp_report_runs; reg public.erp_report_registry;
  req erp_private.global_approval_requests; delivery public.erp_report_delivery_logs;
  company bigint; policy jsonb; facts jsonb; step_def jsonb; principals jsonb;
  steps jsonb := '[]'; ctx jsonb; result jsonb;
  perms text[] := ARRAY['reports.run','reports.export','reports.email'];
BEGIN
  IF auth.uid() IS NULL OR actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE
    OR kind IS NULL OR kind NOT IN ('read','submit','decide','claim','finish')
    THEN RAISE EXCEPTION 'Report delivery unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO m FROM erp_private.report_email_release WHERE run_id=p_run FOR UPDATE;
  SELECT * INTO r FROM public.erp_report_runs WHERE id=p_run AND run_status='success'
    AND output_format='email' AND sensitive_profile='normal' AND cardinality(owner_company_ids)=1 FOR SHARE;
  SELECT * INTO reg FROM public.erp_report_registry WHERE id=r.report_id AND report_code=r.report_code
    AND is_active AND deleted_at IS NULL AND sensitive_profile='normal' AND NOT is_letter_type
    AND coalesce(document_class,'') IN ('','E','F','G') FOR SHARE;
  company := r.owner_company_ids[1];
  perms := perms || coalesce(reg.required_permissions,ARRAY[]::text[]);
  IF m.run_id IS NULL OR reg.id IS NULL OR company IS NULL OR r.run_by IS NULL
    OR (kind<>'read' AND p_digest IS DISTINCT FROM m.digest)
    OR (kind='decide' AND (p_command->>'principalId')::bigint IS DISTINCT FROM actor)
    OR (kind IN ('submit','claim','finish') AND actor<>r.run_by)
    OR erp_private.approval_assignment_permits(r.run_by,NULL,NULL,NULL,ARRAY['reports.run','reports.email','reports.export']) IS NOT TRUE
    OR erp_private.approval_assignment_permits(actor,NULL,company,NULL,perms) IS NOT TRUE
    OR erp_private.approval_assignment_permits(r.run_by,NULL,company,NULL,perms) IS NOT TRUE
    THEN RAISE EXCEPTION 'Report delivery unavailable' USING ERRCODE='42501'; END IF;
  facts := jsonb_build_object('revision',m.digest,'documentFamily',r.report_code,'exception',false);
  policy := erp_private.global_approval_policy('reports.email.send',company,NULL,r.report_code,facts);
  IF policy IS NULL OR coalesce(policy->>'mode','') NOT IN ('single','multiple')
    THEN RAISE EXCEPTION 'No current report delivery policy' USING ERRCODE='42501'; END IF;
  FOR step_def IN SELECT value FROM jsonb_array_elements(policy->'steps') LOOP
    SELECT jsonb_agg(DISTINCT binding.profile_id ORDER BY binding.profile_id) INTO principals
    FROM erp_private.global_approval_bindings binding
    WHERE binding.approval_role_id=(step_def->>'roleId')::bigint AND binding.company_id=company
      AND binding.branch_id IS NULL AND binding.profile_id<>r.run_by
      AND erp_private.global_approval_binding_permits(binding.profile_id,binding.approval_role_id,company,NULL,perms,false,clock_timestamp());
    IF principals IS NULL THEN RAISE EXCEPTION 'No current report reviewer' USING ERRCODE='42501'; END IF;
    steps := steps || jsonb_build_array(step_def || jsonb_build_object('principals',principals,'permissions',perms));
  END LOOP;
  IF jsonb_array_length(steps)=0 THEN RAISE EXCEPTION 'No report reviewer'; END IF;
  SELECT * INTO req FROM erp_private.global_approval_requests WHERE request_id=m.request_id FOR UPDATE;
  IF kind='read' THEN
    IF req.request_id IS NULL OR req.route IS DISTINCT FROM steps OR req.policy_id IS DISTINCT FROM (policy->>'policyId')::uuid
      OR req.version IS DISTINCT FROM (policy->>'version')::int
      OR (actor<>r.run_by AND (req.state<>'awaiting' OR (steps->(req.step-1)->'principals' @> to_jsonb(actor)) IS NOT TRUE))
      THEN RAISE EXCEPTION 'Report review unavailable' USING ERRCODE='42501'; END IF;
    RETURN jsonb_build_object('requestId',req.request_id,'operationId',req.operation_id,'step',req.step,
      'state',req.state,'mine',actor=r.run_by,'digest',m.digest,'reportCode',r.report_code);
  END IF;
  ctx := jsonb_build_object('companyId',company,'branchId',NULL,'action','reports.email.send',
    'module','reports','subtype',r.report_code,'facts',facts,'subject',p_run::text,'occurrence','email',
    'revision',m.digest,'digest',m.digest,'policyId',policy->'policyId','version',policy->'version',
    'steps',steps,'excluded',jsonb_build_array(r.run_by),'actorPermissions',perms);
  IF kind='finish' THEN
    SELECT * INTO delivery FROM public.erp_report_delivery_logs WHERE id=m.delivery_log_id AND run_id=p_run FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Provider outcome unconfirmed'; END IF;
    kind := CASE WHEN delivery.delivery_status='provider_accepted' THEN 'confirm' ELSE 'uncertain' END;
    IF kind='confirm' THEN
      ctx := ctx || jsonb_build_object('nativeReceipt',ctx || jsonb_build_object('status','committed',
        'requestId',req.request_id,'operationId',req.operation_id,'reservedBy',actor,
        'nativeReference','erp_report_delivery_logs/'||delivery.id,'committedAt',delivery.sent_at));
    END IF;
  END IF;
  result := erp_private.global_approval_transition(ctx, p_command || jsonb_build_object(
    'kind',kind,'revision',m.digest,'action','reports.email.send','subject',p_run::text,'occurrence','email'));
  IF m.request_id IS NULL AND kind='submit' THEN
    UPDATE erp_private.report_email_release SET request_id=(result->>'requestId')::uuid WHERE run_id=p_run;
  END IF;
  RETURN result;
END $fn$;
CREATE FUNCTION public.global_report_mail_step(p_run bigint,p_digest text,p_command jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$
  SELECT erp_private.global_report_mail_step(p_run,p_digest,p_command)
$fn$;
REVOKE ALL ON FUNCTION erp_private.global_report_mail_step(bigint,text,jsonb),public.global_report_mail_step(bigint,text,jsonb)
 FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION erp_private.global_report_mail_step(bigint,text,jsonb),public.global_report_mail_step(bigint,text,jsonb)
 TO authenticated;
-- Candidate IDs stay on the server until the session-bound adapter has
-- verified current role bindings, native permissions and the published policy.
CREATE FUNCTION public.global_report_mail_candidates(p_actor bigint,p_code text,p_before bigint)
RETURNS TABLE(run_id bigint) LANGUAGE sql SECURITY DEFINER SET search_path='' AS $fn$
  SELECT m.run_id FROM erp_private.report_email_release m
  JOIN erp_private.global_approval_requests q ON q.request_id=m.request_id
  JOIN public.erp_report_runs r ON r.id=m.run_id
  WHERE q.action='reports.email.send' AND r.report_code=p_code AND (p_before IS NULL OR m.run_id<p_before)
    AND ((q.requester=p_actor AND q.state IN ('awaiting','authorized','executing','reconciliation'))
      OR (q.state='awaiting' AND q.route->(q.step-1)->'principals' @> to_jsonb(p_actor)
          AND NOT EXISTS (SELECT FROM erp_private.global_approval_decision_events e WHERE
            e.request_id=q.request_id AND e.kind='decide' AND (e.actor=p_actor OR e.principal=p_actor))))
  ORDER BY m.run_id DESC LIMIT 11
$fn$;
REVOKE ALL ON FUNCTION public.global_report_mail_candidates(bigint,text,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.global_report_mail_candidates(bigint,text,bigint) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
