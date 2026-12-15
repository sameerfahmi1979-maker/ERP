-- Revision 4. Keep the original submission keys and immutable Review receipts.
-- Only a Catalog run may take the decision lease. No policy, session, case,
-- historical event or master row is rewritten at cutover.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

ALTER TABLE erp_private.dms_catalog_submissions
  ADD COLUMN catalog_run_id uuid,
  ADD COLUMN catalog_run_token uuid,
  ADD COLUMN catalog_source_reads smallint NOT NULL DEFAULT 0 CHECK (catalog_source_reads BETWEEN 0 AND 2),
  ADD CONSTRAINT dms_catalog_run_pair CHECK ((catalog_run_id IS NULL)=(catalog_run_token IS NULL));

-- Fence the old authenticated writer, including calls using an otherwise
-- current Review job. Return idle to an authenticated legacy poller.
CREATE OR REPLACE FUNCTION public.dms_four_catalog_next(p_company bigint,p_branch bigint,p_worker text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $retired$
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL OR NOT EXISTS (
    SELECT FROM erp_private.dms_pipeline_agent_controls c
    WHERE (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)=
      (p_company,p_branch,'review',p_worker,auth.uid())
      AND erp_private.dms_pipeline_control('review',p_company,p_branch,p_worker,c.control_version) IS TRUE
  ) THEN RAISE EXCEPTION 'Legacy poll denied' USING ERRCODE='42501'; END IF;
  RETURN '{"state":"idle"}';
END $retired$;
REVOKE ALL ON FUNCTION public.dms_four_catalog_next(bigint,bigint,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION erp_private.dms_catalog_review_authorize(p_company bigint,p_branch bigint,p_worker text)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $actor$
DECLARE actor bigint; version bigint;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Catalog authorization denied' USING ERRCODE='42501';
  END IF;
  SELECT m.actor_id,c.control_version INTO actor,version
    FROM erp_private.dms_pipeline_agent_controls c
    JOIN erp_private.dms_machine_sessions m ON (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id)=
      (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)
    WHERE (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)=
      (p_company,p_branch,'catalog',p_worker,auth.uid())
      AND m.actor_id=public.current_user_profile_id() AND m.session_id::text=auth.jwt()->>'session_id'
      AND m.enabled AND m.access_expires_at>clock_timestamp() FOR SHARE OF c,m;
  IF NOT FOUND OR erp_private.dms_pipeline_control('catalog',p_company,p_branch,p_worker,version) IS NOT TRUE
    OR erp_private.dms_catalog_worker_allowed(p_company,p_branch,'catalog') IS NOT TRUE THEN
    RAISE EXCEPTION 'Catalog authorization denied' USING ERRCODE='42501';
  END IF;
  RETURN actor;
END $actor$;

-- A manual Run Now and a scheduled run both need the exact native cycle.
-- A replacement run using the same control cannot inherit another's claim.
CREATE OR REPLACE FUNCTION erp_private.dms_catalog_review_window(p_company bigint,p_branch bigint,p_worker text)
RETURNS bigint LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $window$
  SELECT a.control_version FROM erp_private.dms_pipeline_agent_controls a
    WHERE (a.company_id,a.branch_id,a.worker_id,a.stage_key)=(p_company,p_branch,p_worker,'catalog')
      AND a.enabled AND NOT a.paused AND a.mode='recommend' AND a.acknowledged_version=a.control_version
      AND erp_private.dms_pipeline_in_window((clock_timestamp() AT TIME ZONE a.time_zone)::time,a.window_start,a.window_end)
    FOR SHARE OF a
$window$;

CREATE FUNCTION erp_private.dms_catalog_run_until(p_company bigint,p_branch bigint,p_worker text,
  p_control_version bigint,p_run uuid,p_token uuid)
RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $cycle$
  SELECT r.lease_until FROM erp_private.dms_pipeline_agent_runs r
    WHERE (r.company_id,r.branch_id,r.stage_key,r.control_version,r.id,r.lease_token)=
      (p_company,p_branch,'catalog',p_control_version,p_run,p_token)
      AND r.status='running' AND r.trigger_kind IN ('scheduled','manual')
      AND r.lease_until>clock_timestamp() AND r.finished_at IS NULL
      AND r.control_version=erp_private.dms_catalog_review_window(p_company,p_branch,p_worker)
    FOR SHARE OF r
$cycle$;

-- Ready nominations include an unpinned, held Fill or a pinned Fill with
-- Review waiting on that same revision. Never compete with a processing job,
-- unresolved side effect, unrelated retry, settled Review or filing action.
CREATE OR REPLACE FUNCTION erp_private.dms_catalog_reviewable(
  q erp_private.dms_catalog_submissions,c erp_private.dms_pipeline_cases,j erp_private.dms_pipeline_jobs,
  p_callback boolean
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $ready$
  SELECT (
    c.source_available AND (q.case_id,q.company_id,q.branch_id,q.intake_id,q.source_hash)=
      (c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash)
    AND (j.id,j.case_id,j.stage_key,j.company_id,j.branch_id)=(q.job_id,c.id,'ai_fill',c.company_id,c.branch_id)
    AND (NOT p_callback OR erp_private.dms_catalog_run_until(q.company_id,q.branch_id,q.review_worker,
      q.review_control_version,q.catalog_run_id,q.catalog_run_token)>clock_timestamp())
    AND NOT j.effect_pending AND j.lease_until IS NULL
    AND ((c.result_id IS NULL AND j.status='blocked' AND (NOT p_callback OR q.held_review_id IS NULL)) OR
      (c.result_id=q.result_id AND j.status='completed' AND j.outcome='filled'
       AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs v
         WHERE (v.case_id,v.company_id,v.branch_id,v.stage_key,v.revision_id)=
               (c.id,c.company_id,c.branch_id,'review',q.result_id)
           AND ((v.status='blocked' AND v.outcome='held') OR v.status IN ('pending','retry'))
           AND NOT v.effect_pending AND v.lease_until IS NULL
           AND (NOT p_callback OR (q.held_review_id,q.held_review_fence)=(v.id,v.fence))
         FOR SHARE OF v)))
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=z.operation_id
      WHERE z.case_id=c.id AND (z.status='processing' OR z.effect_pending
        OR (z.status IN ('pending','retry') AND (z.stage_key NOT IN ('review','lifecycle')
          OR z.revision_id IS DISTINCT FROM c.result_id))
        OR (d.operation_id IS NOT NULL AND d.settled_at IS NULL)))
  ) IS TRUE
$ready$;

CREATE OR REPLACE FUNCTION erp_private.dms_catalog_actor(p_job bigint,p_operation uuid,p_fence bigint,p_stage text)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $actor$
DECLARE q erp_private.dms_catalog_submissions; actor bigint;
BEGIN
  IF p_stage='ai_fill' THEN
    RETURN erp_private.dms_catalog_authorize(p_job,p_operation,p_fence,'ai_fill');
  END IF;
  SELECT x.* INTO q FROM erp_private.dms_catalog_submissions x
    WHERE p_stage='catalog' AND (x.job_id,x.review_operation,x.review_fence)=(p_job,p_operation,p_fence)
      AND x.catalog_run_id IS NOT NULL AND x.review_until>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Catalog lease required' USING ERRCODE='42501'; END IF;
  actor:=erp_private.dms_catalog_review_authorize(q.company_id,q.branch_id,q.review_worker);
  IF actor IS NULL OR actor=q.proposer OR NOT EXISTS (
    SELECT FROM erp_private.dms_catalog_submissions cur
    JOIN erp_private.dms_standing_worker_policies w ON (w.company_id,w.branch_id,w.worker_id,w.worker_actor,w.stage,w.source_key)
      =(cur.company_id,cur.branch_id,cur.review_worker,actor,'catalog',cur.source_key)
    JOIN erp_private.dms_pipeline_cases c ON c.id=cur.case_id
    JOIN erp_private.dms_pipeline_jobs j ON j.id=cur.job_id
    WHERE (cur.job_id,cur.review_operation,cur.review_fence)=(p_job,p_operation,p_fence)
      AND cur.review_until>clock_timestamp() AND w.enabled AND w.revoked_at IS NULL
      AND erp_private.dms_r3_case_context(c)->>'sourceKey'=cur.source_key
      AND erp_private.dms_catalog_reviewable(cur,c,j,true)
    FOR SHARE OF w,j FOR UPDATE OF c,cur)
    THEN RAISE EXCEPTION 'Catalog lease lost' USING ERRCODE='42501'; END IF;
  RETURN actor;
END $actor$;

CREATE FUNCTION public.dms_four_catalog_next(p_company bigint,p_branch bigint,p_worker text,
  p_control_version bigint,p_run uuid,p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $next$
DECLARE q erp_private.dms_catalog_submissions; c erp_private.dms_pipeline_cases; actor bigint; proof text;
  held_id bigint; held_fence bigint; run_until timestamptz;
BEGIN
  actor:=erp_private.dms_catalog_review_authorize(p_company,p_branch,p_worker);
  PERFORM pg_advisory_xact_lock(hashtextextended('dms-pipeline-claim:'||p_company||':'||p_branch||':catalog',0));
  run_until:=erp_private.dms_catalog_run_until(p_company,p_branch,p_worker,p_control_version,p_run,p_token);
  IF run_until IS NULL THEN RAISE EXCEPTION 'Catalog run lost' USING ERRCODE='42501'; END IF;
  IF (SELECT count(*) FROM erp_private.dms_catalog_submissions z
      WHERE (z.company_id,z.branch_id,z.review_control_version,z.catalog_run_id,z.catalog_run_token)=
        (p_company,p_branch,p_control_version,p_run,p_token)
        AND z.decision IS NULL AND z.review_until>clock_timestamp()) >=
    (SELECT a.max_concurrency FROM erp_private.dms_pipeline_agent_controls a
      WHERE (a.company_id,a.branch_id,a.stage_key)=(p_company,p_branch,'catalog'))
    THEN RETURN '{"state":"idle"}'; END IF;
  FOR q IN SELECT x.* FROM erp_private.dms_catalog_submissions x
    JOIN erp_private.dms_pipeline_jobs j ON j.id=x.job_id
    JOIN erp_private.dms_pipeline_cases pc ON pc.id=x.case_id
    JOIN public.dms_upload_sessions s ON s.id=x.intake_id AND s.ai_result_id=x.result_id
    JOIN erp_private.dms_standing_worker_policies w ON (w.company_id,w.branch_id,w.stage,w.worker_actor,w.worker_id,w.source_key)
      =(p_company,p_branch,'catalog',actor,p_worker,x.source_key) AND w.enabled AND w.revoked_at IS NULL
    WHERE (x.company_id,x.branch_id)=(p_company,p_branch) AND x.proposer<>actor AND x.decision IS NULL
      AND (x.review_until IS NULL OR x.review_until<=clock_timestamp() OR
        (x.review_control_version,x.catalog_run_id,x.catalog_run_token) IS DISTINCT FROM (p_control_version,p_run,p_token))
      AND (x.retry_at IS NULL OR x.retry_at<=clock_timestamp())
      AND erp_private.dms_catalog_reviewable(x,pc,j,false)
      AND erp_private.dms_catalog_intake_free(s,NULL) IS TRUE
    ORDER BY coalesce(x.retry_at,x.review_until,x.created_at),x.review_fence,x.result_id
    LIMIT 16 FOR UPDATE OF x,pc SKIP LOCKED FOR SHARE OF j
  LOOP
    SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=q.case_id;
    -- Bad early rows must not permanently occupy the first scan window.
    BEGIN
      proof:=erp_private.dms_catalog_source(c,q.result_id,q.job_id,q.proposer,q.source_key);
    EXCEPTION WHEN data_exception OR no_data_found THEN
      proof:=NULL;
    END;
    IF proof IS DISTINCT FROM q.analysis_digest THEN
      PERFORM erp_private.dms_catalog_defer(q,actor,'source_changed');
      CONTINUE;
    END IF;
    -- A normal retry on the same result keeps its operation UUID but advances
    -- the Review fence. Do not let a prior lease survive that retry.
    held_id:=NULL;
    held_fence:=NULL;
    IF c.result_id IS NOT NULL THEN
      SELECT v.id,v.fence INTO held_id,held_fence FROM erp_private.dms_pipeline_jobs v
        WHERE (v.case_id,v.stage_key,v.revision_id)=(c.id,'review',q.result_id)
          AND ((v.status='blocked' AND v.outcome='held') OR v.status IN ('pending','retry'))
          AND NOT v.effect_pending AND v.lease_until IS NULL FOR SHARE;
      IF NOT FOUND THEN CONTINUE; END IF;
    END IF;
    IF run_until<=clock_timestamp() THEN RAISE EXCEPTION 'Catalog run expired' USING ERRCODE='42501'; END IF;
    UPDATE erp_private.dms_catalog_submissions SET review_operation=gen_random_uuid(),
      held_review_id=held_id,held_review_fence=held_fence,review_control_version=p_control_version,
      catalog_run_id=p_run,catalog_run_token=p_token,catalog_source_reads=0,
      review_fence=review_fence+1,review_worker=p_worker,review_until=least(run_until,clock_timestamp()+interval '8 minutes'),retry_at=NULL
      WHERE result_id=q.result_id RETURNING * INTO q;
    INSERT INTO erp_private.dms_catalog_review_events(result_id,review_fence,operation_id,actor_id,reason)
      VALUES(q.result_id,q.review_fence,q.review_operation,actor,'claimed');
    RETURN jsonb_build_object('state','claimed','jobId',q.job_id,'operationId',q.review_operation,'fence',q.review_fence,
      'companyId',p_company,'branchId',p_branch,'intakeId',q.intake_id,'resultId',q.result_id,
      'sourceHash',q.source_hash,'proposal',q.proposal);
  END LOOP;
  RETURN '{"state":"idle"}';
END $next$;

-- Return the native F07 proof only for the exact original of this live lease.
-- Catalog has neither upload nor filing rights. Restrict this path to generic
-- intakes without a batch or an original subject, in the registered HR scope.
CREATE FUNCTION public.dms_four_catalog_source(p_job bigint,p_fence bigint,p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $source$
DECLARE actor bigint; q erp_private.dms_catalog_submissions; c erp_private.dms_pipeline_cases;
  s public.dms_upload_sessions;
BEGIN
  actor:=erp_private.dms_catalog_actor(p_job,p_operation,p_fence,'catalog');
  SELECT * INTO STRICT q FROM erp_private.dms_catalog_submissions WHERE job_id=p_job;
  SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=q.case_id;
  IF q.decision IS NOT NULL OR erp_private.business_principal_is_active() IS NOT TRUE
    OR erp_private.dms_standing_policy_grants(actor,c.company_id,c.branch_id,'catalog') IS NOT TRUE
    OR erp_private.dms_catalog_source(c,q.result_id,q.job_id,q.proposer,q.source_key) IS DISTINCT FROM q.analysis_digest
    THEN RAISE EXCEPTION 'Catalog original unavailable' USING ERRCODE='42501'; END IF;
  SELECT u.* INTO s FROM public.dms_upload_sessions u
    JOIN erp_private.f07_intake_sources a ON a.upload_session_id=u.id AND a.sha256=q.source_hash
      AND a.source=erp_private.f07_intake_source_row(u)
    JOIN storage.objects o ON o.bucket_id='dms-temp' AND o.name=u.temp_storage_path
      AND (o.id,o.version,o.updated_at)=(a.object_id,a.object_version,a.object_updated_at)
      AND o.metadata->>'size'=u.file_size_bytes::text AND o.metadata->>'mimetype'=u.mime_type
    WHERE (u.id,u.owning_company_id,u.owning_branch_id,u.ai_result_id,u.sha256_hash)=
      (q.intake_id,q.company_id,q.branch_id,q.result_id,q.source_hash)
      AND u.file_size_bytes BETWEEN 1 AND 52428800 AND u.uploaded_by<>actor
      AND u.origin_entity_type IS NULL AND u.origin_entity_id IS NULL AND u.batch_id IS NULL
      AND erp_private.dms_catalog_intake_free(u,NULL) IS TRUE FOR SHARE OF u,a,o;
  IF NOT FOUND OR q.review_until<=clock_timestamp() THEN
    RAISE EXCEPTION 'Catalog original unavailable' USING ERRCODE='42501';
  END IF;
  UPDATE erp_private.dms_catalog_submissions SET catalog_source_reads=least(catalog_source_reads+1,2)
    WHERE result_id=q.result_id;
  RETURN jsonb_build_object('source',erp_private.f07_intake_source_row(s),'actorId',actor,
    'authSessionId',auth.jwt()->>'session_id');
END $source$;

-- A pending qualification waits for a new matching example. Transient errors
-- retain the native bounded backoff. Neither path consumes the original.
ALTER TABLE erp_private.dms_catalog_review_events
  DROP CONSTRAINT dms_catalog_review_events_reason_check,
  ADD CONSTRAINT dms_catalog_review_events_reason_check CHECK (reason IN (
    'source_changed','source_unavailable','evidence_unavailable','catalog_unavailable','worker_interrupted',
    'mixed_source','purpose_unverified','proposal_mismatch','unsafe_source','contradiction','rejected','conflict',
    'published','claimed','qualification_pending'));

-- Keep the exact proposal validator, source recheck, idempotent receipt and
-- publication transaction. Refuse migration if any reviewed guard drifted.
DO $patch$
DECLARE body text; edit record; target regprocedure;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('erp_private.dms_catalog_defer(erp_private.dms_catalog_submissions,bigint,text)',
      $a$UPDATE erp_private.dms_catalog_submissions SET retry_at=due$a$,
      $a$IF p_reason='qualification_pending' THEN due:='infinity'::timestamptz; END IF;
  UPDATE erp_private.dms_catalog_submissions SET retry_at=due$a$),
    ('erp_private.dms_catalog_authorize(bigint,uuid,bigint,text)',
      $a$p_stage IS NULL OR p_stage NOT IN ('ai_fill','review')$a$,
      $a$p_stage IS DISTINCT FROM 'ai_fill'$a$),
    ('public.dms_four_catalog_aliases(bigint,uuid,bigint)',
      $a$THEN 'ai_fill' ELSE 'review' END$a$,$a$THEN 'ai_fill' ELSE 'catalog' END$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$THEN 'ai_fill' ELSE 'review' END$a$,$a$THEN 'ai_fill' ELSE 'catalog' END$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$OR (j.stage_key='review' AND (c.result_id IS DISTINCT FROM rid OR j.revision_id<>rid))
    OR erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,'ai_fill') IS NOT TRUE$a$,
      $a$OR j.stage_key IS DISTINCT FROM 'ai_fill'
    OR (p_action='propose' AND erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,'ai_fill') IS NOT TRUE)$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$'aliases','layout','metadata','tags']<>'{}'::jsonb$a$,
      $a$'aliases','layout','metadata','tags','evidenceKey']<>'{}'::jsonb
      OR (p_data ? 'evidenceKey' AND (jsonb_typeof(p_data->'evidenceKey')<>'string'
          OR p_data->>'evidenceKey' !~ '^[a-f0-9]{64}$'))$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$IF p_data IS DISTINCT FROM q.proposal THEN$a$,
      $a$IF q.catalog_source_reads<>2 THEN RAISE EXCEPTION 'Catalog source recheck required' USING ERRCODE='42501'; END IF;
    IF p_data IS DISTINCT FROM q.proposal THEN$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$verdict:='published';$a$,
      $a$IF replay_needed IS NULL THEN verdict:='qualification_pending';
      ELSE verdict:='published'; END IF;$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$IF (held AND q.review_until<=clock_timestamp()) OR (NOT held AND j.lease_until<=clock_timestamp())
    OR erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,'review') IS NOT TRUE
    THEN RAISE EXCEPTION 'Catalog authority expired' USING ERRCODE='42501'; END IF;$a$,
      $a$IF erp_private.dms_catalog_review_authorize(c.company_id,c.branch_id,q.review_worker) IS DISTINCT FROM actor
    OR erp_private.dms_catalog_run_until(c.company_id,c.branch_id,q.review_worker,q.review_control_version,
         q.catalog_run_id,q.catalog_run_token) IS NULL OR (q.review_until>clock_timestamp()) IS NOT TRUE
    THEN RAISE EXCEPTION 'Catalog authority expired' USING ERRCODE='42501'; END IF;
  IF verdict='qualification_pending' THEN
    PERFORM erp_private.dms_catalog_defer(q,actor,verdict);
    RETURN '{"state":"held"}';
  END IF;$a$),
    -- Check before selecting a job AND again under the case lock. A claim on
    -- another case never waits for a Catalog decision on this one.
    ('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)',
      $a$AND erp_private.dms_pipeline_current_job(j, c, s)$a$,
      $a$AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_submissions x
      WHERE x.case_id=j.case_id AND x.result_id=j.revision_id AND j.stage_key IN ('review','lifecycle')
        AND x.decision IS NULL AND x.catalog_run_id IS NOT NULL AND x.review_until>clock_timestamp())
    AND erp_private.dms_pipeline_current_job(j, c, s)$a$),
    ('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)',
      $a$IF NOT erp_private.dms_pipeline_current_job(job, item, intake) THEN RETURN NULL; END IF;$a$,
      $a$IF NOT erp_private.dms_pipeline_current_job(job, item, intake) THEN RETURN NULL; END IF;
  IF job.stage_key IN ('review','lifecycle') AND EXISTS (SELECT FROM erp_private.dms_catalog_submissions x
      WHERE x.case_id=job.case_id AND x.result_id=job.revision_id AND x.decision IS NULL
        AND x.catalog_run_id IS NOT NULL AND x.review_until>clock_timestamp()) THEN RETURN NULL; END IF;$a$)
    ) AS changes(signature,anchor,replacement)
  LOOP
    target:=edit.signature::regprocedure;
    body:=pg_get_functiondef(target);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2
      THEN RAISE EXCEPTION 'Unreviewed catalog definition %',target; END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;

REVOKE ALL ON FUNCTION erp_private.dms_catalog_run_until(bigint,bigint,text,bigint,uuid,uuid),
  erp_private.dms_catalog_review_authorize(bigint,bigint,text),
  erp_private.dms_catalog_review_window(bigint,bigint,text),
  erp_private.dms_catalog_reviewable(erp_private.dms_catalog_submissions,erp_private.dms_pipeline_cases,
    erp_private.dms_pipeline_jobs,boolean),
  erp_private.dms_catalog_actor(bigint,uuid,bigint,text),
  public.dms_four_catalog_next(bigint,bigint,text,bigint,uuid,uuid),
  public.dms_four_catalog_source(bigint,bigint,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_catalog_next(bigint,bigint,text),
  public.dms_four_catalog_next(bigint,bigint,text,bigint,uuid,uuid),
  public.dms_four_catalog_source(bigint,bigint,uuid) TO authenticated;
COMMIT;
