-- Revisit an independently verifiable catalog proposal even when a normal
-- Review held the pinned result. Never change that hold, approve a document,
-- refresh a worker or reset a provider dispatch from the catalog queue.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

ALTER TABLE erp_private.dms_catalog_submissions ADD COLUMN retry_at timestamptz,
  ADD COLUMN review_control_version bigint,
  ADD COLUMN held_review_id bigint, ADD COLUMN held_review_fence bigint,
  ADD COLUMN deferrals integer NOT NULL DEFAULT 0 CHECK (deferrals>=0);
CREATE TABLE erp_private.dms_catalog_review_events (
  result_id bigint NOT NULL REFERENCES erp_private.dms_catalog_submissions(result_id),
  review_fence bigint NOT NULL,
  operation_id uuid,
  actor_id bigint NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK(reason IN ('source_changed','source_unavailable','evidence_unavailable',
    'catalog_unavailable','worker_interrupted','mixed_source','purpose_unverified',
    'proposal_mismatch','unsafe_source','contradiction','rejected','conflict','published','claimed')),
  retry_at timestamptz
);
CREATE INDEX dms_catalog_review_history ON erp_private.dms_catalog_review_events(result_id,occurred_at);
ALTER TABLE erp_private.dms_catalog_review_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE erp_private.dms_catalog_review_events FROM PUBLIC,anon,authenticated,service_role;

-- Match the native schedule for Review. An old catalog lease cannot inherit
-- an acknowledged replacement control after a pause or worker rebind.
CREATE FUNCTION erp_private.dms_catalog_review_window(p_company bigint,p_branch bigint,p_worker text)
RETURNS bigint LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $window$
  SELECT a.control_version FROM erp_private.dms_pipeline_agent_controls a
  WHERE (a.company_id,a.branch_id,a.worker_id,a.stage_key)=(p_company,p_branch,p_worker,'review')
    AND a.enabled AND NOT a.paused AND a.mode='recommend' AND a.acknowledged_version=a.control_version
    AND erp_private.dms_pipeline_in_window((clock_timestamp() AT TIME ZONE a.time_zone)::time,a.window_start,a.window_end)
    AND (a.daily_time IS NULL OR EXISTS (
      SELECT FROM erp_private.dms_pipeline_agent_runs r
      WHERE (r.company_id,r.branch_id,r.stage_key,r.control_version)=(p_company,p_branch,'review',a.control_version)
        AND r.status='running' AND r.lease_token IS NOT NULL AND r.lease_until>clock_timestamp() FOR SHARE))
  FOR SHARE OF a
$window$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_review_window(bigint,bigint,text)
  FROM PUBLIC,anon,authenticated,service_role;

-- Same check under the case lock on claim and again on callback. Only
-- the matching Review revision may authorize this second, catalog-only path.
CREATE FUNCTION erp_private.dms_catalog_reviewable(
  q erp_private.dms_catalog_submissions,c erp_private.dms_pipeline_cases,j erp_private.dms_pipeline_jobs,
  p_callback boolean
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $ready$
  SELECT (
    c.source_available AND (q.case_id,q.company_id,q.branch_id,q.intake_id,q.source_hash)=
      (c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash)
    AND (j.id,j.case_id,j.stage_key,j.company_id,j.branch_id)=(q.job_id,c.id,'ai_fill',c.company_id,c.branch_id)
    AND (NOT p_callback OR q.review_control_version=
      erp_private.dms_catalog_review_window(q.company_id,q.branch_id,q.review_worker))
    AND NOT j.effect_pending AND j.lease_until IS NULL
    AND ((c.result_id IS NULL AND j.status='blocked' AND (NOT p_callback OR q.held_review_id IS NULL)) OR
      (c.result_id=q.result_id AND j.status='completed' AND j.outcome='filled'
       AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs v
         WHERE (v.case_id,v.company_id,v.branch_id,v.stage_key,v.revision_id)=
               (c.id,c.company_id,c.branch_id,'review',q.result_id)
           AND v.status='blocked' AND v.outcome='held' AND NOT v.effect_pending
           AND v.lease_until IS NULL
           AND (NOT p_callback OR (q.held_review_id,q.held_review_fence)=(v.id,v.fence))
         FOR SHARE OF v)))
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=z.operation_id
      WHERE z.case_id=c.id AND (z.status IN ('pending','retry','processing') OR z.effect_pending
        OR (d.operation_id IS NOT NULL AND d.settled_at IS NULL)))
  ) IS TRUE
$ready$;

-- Delay transient failures and invalidate the old lease immediately. Neither
-- a failed read nor a changed proof is a decision about the proposal.
CREATE FUNCTION erp_private.dms_catalog_defer(q erp_private.dms_catalog_submissions,
  p_actor bigint,p_reason text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $delay$
DECLARE due timestamptz;
BEGIN
  due:=clock_timestamp()+make_interval(secs=>least(900,30*(1<<least(q.deferrals,5))));
  UPDATE erp_private.dms_catalog_submissions SET retry_at=due,deferrals=deferrals+1,
    review_worker=NULL,review_until=NULL,review_operation=NULL
    WHERE result_id=q.result_id AND decision IS NULL AND review_fence=q.review_fence
      AND review_operation IS NOT DISTINCT FROM q.review_operation;
  IF NOT FOUND THEN RAISE EXCEPTION 'Catalog lease lost' USING ERRCODE='42501'; END IF;
  INSERT INTO erp_private.dms_catalog_review_events(result_id,review_fence,operation_id,actor_id,reason,retry_at)
    VALUES(q.result_id,q.review_fence,q.review_operation,p_actor,p_reason,due);
END $delay$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_defer(erp_private.dms_catalog_submissions,bigint,text),
  erp_private.dms_catalog_reviewable(erp_private.dms_catalog_submissions,erp_private.dms_pipeline_cases,
    erp_private.dms_pipeline_jobs,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.dms_four_catalog_next(p_company bigint,p_branch bigint,p_worker text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $next$
DECLARE q erp_private.dms_catalog_submissions; c erp_private.dms_pipeline_cases; actor bigint; proof text;
  held_id bigint; held_fence bigint; control_pin bigint;
BEGIN
  actor:=erp_private.dms_catalog_review_authorize(p_company,p_branch,p_worker);
  IF actor IS NULL OR erp_private.dms_catalog_worker_allowed(p_company,p_branch,'ai_fill') IS NOT TRUE
    THEN RAISE EXCEPTION 'Catalog worker unavailable' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dms-pipeline-claim:'||p_company||':'||p_branch||':review',0));
  control_pin:=erp_private.dms_catalog_review_window(p_company,p_branch,p_worker);
  IF control_pin IS NULL OR
    (SELECT count(*) FROM erp_private.dms_pipeline_jobs z
      WHERE (z.company_id,z.branch_id,z.stage_key,z.control_version)=(p_company,p_branch,'review',control_pin)
        AND z.status='processing' AND z.lease_until>clock_timestamp()) +
    (SELECT count(*) FROM erp_private.dms_catalog_submissions z
      WHERE (z.company_id,z.branch_id,z.review_control_version)=(p_company,p_branch,control_pin)
        AND z.decision IS NULL AND z.review_until>clock_timestamp()) >=
    (SELECT a.max_concurrency FROM erp_private.dms_pipeline_agent_controls a
      WHERE (a.company_id,a.branch_id,a.stage_key)=(p_company,p_branch,'review'))
    THEN RETURN '{"state":"idle"}'; END IF;
  FOR q IN SELECT x.* FROM erp_private.dms_catalog_submissions x
    JOIN erp_private.dms_pipeline_jobs j ON j.id=x.job_id
    JOIN erp_private.dms_pipeline_cases pc ON pc.id=x.case_id
    JOIN public.dms_upload_sessions s ON s.id=x.intake_id AND s.ai_result_id=x.result_id
    JOIN erp_private.dms_standing_worker_policies w ON (w.company_id,w.branch_id,w.stage,w.worker_actor,w.worker_id,w.source_key)
      =(p_company,p_branch,'review',actor,p_worker,x.source_key) AND w.enabled AND w.revoked_at IS NULL
    WHERE (x.company_id,x.branch_id)=(p_company,p_branch) AND x.proposer<>actor AND x.decision IS NULL
      AND (x.review_until IS NULL OR x.review_until<=clock_timestamp() OR x.review_control_version IS DISTINCT FROM control_pin)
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
          AND v.status='blocked' AND v.outcome='held' AND NOT v.effect_pending FOR SHARE;
      IF NOT FOUND THEN CONTINUE; END IF;
    END IF;
    UPDATE erp_private.dms_catalog_submissions SET review_operation=gen_random_uuid(),
      held_review_id=held_id,held_review_fence=held_fence,review_control_version=control_pin,
      review_fence=review_fence+1,review_worker=p_worker,review_until=clock_timestamp()+interval '8 minutes',retry_at=NULL
      WHERE result_id=q.result_id RETURNING * INTO q;
    INSERT INTO erp_private.dms_catalog_review_events(result_id,review_fence,operation_id,actor_id,reason)
      VALUES(q.result_id,q.review_fence,q.review_operation,actor,'claimed');
    RETURN jsonb_build_object('state','claimed','jobId',q.job_id,'operationId',q.review_operation,'fence',q.review_fence,
      'companyId',p_company,'branchId',p_branch,'intakeId',q.intake_id,'resultId',q.result_id,
      'sourceHash',q.source_hash,'proposal',q.proposal);
  END LOOP;
  RETURN '{"state":"idle"}';
END $next$;

-- Keep all existing authority checks on regular Review and AI Fill.
-- Fail if a deployment changed a relevant signature or guard.
DO $patch$
DECLARE body text; edit record; target regprocedure;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('erp_private.dms_catalog_actor(bigint,uuid,bigint,text)',
      $a$c.id=cur.case_id AND c.result_id IS NULL$a$,$a$c.id=cur.case_id$a$),
    ('erp_private.dms_catalog_actor(bigint,uuid,bigint,text)',
      $a$j.id=cur.job_id AND j.status='blocked' AND NOT j.effect_pending$a$,
      $a$j.id=cur.job_id AND erp_private.dms_catalog_reviewable(cur,c,j,true)$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$p_action NOT IN ('propose','inspect','activate','reject')$a$,
      $a$p_action NOT IN ('propose','inspect','activate','reject','defer')$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$IF p_action='reject' THEN verdict:='rejected';$a$,
      $a$IF p_action='defer' THEN
    IF NOT held OR q.review_until IS NULL OR q.review_until<=clock_timestamp()
      OR q.review_operation IS DISTINCT FROM p_operation OR q.review_fence<>p_fence
      OR (p_data-ARRAY['resultId','sourceHash','reason'])<>'{}'::jsonb
      OR coalesce(p_data->>'reason','') NOT IN
        ('source_unavailable','evidence_unavailable','catalog_unavailable','worker_interrupted')
      THEN RAISE EXCEPTION 'Invalid catalog deferral' USING ERRCODE='42501'; END IF;
    PERFORM erp_private.dms_catalog_defer(q,actor,p_data->>'reason');
    RETURN '{"state":"deferred"}';
  END IF;
  IF p_action='reject' THEN
    IF p_data ? 'reason' AND coalesce(p_data->>'reason','') NOT IN
       ('mixed_source','purpose_unverified','proposal_mismatch','unsafe_source','contradiction')
      THEN RAISE EXCEPTION 'Invalid rejection reason' USING ERRCODE='22023'; END IF;
    verdict:='rejected';$a$),
    ('public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)',
      $a$UPDATE erp_private.dms_catalog_submissions SET reviewer=actor,decided_at=clock_timestamp(),decision=verdict$a$,
      $a$INSERT INTO erp_private.dms_catalog_review_events(result_id,review_fence,operation_id,actor_id,reason)
    VALUES(rid,p_fence,p_operation,actor,CASE WHEN verdict='rejected' THEN coalesce(p_data->>'reason',verdict) ELSE verdict END);
  UPDATE erp_private.dms_catalog_submissions SET reviewer=actor,decided_at=clock_timestamp(),decision=verdict,retry_at=NULL$a$)
    ) AS changes(signature,anchor,replacement)
  LOOP
    target:=edit.signature::regprocedure;
    body:=pg_get_functiondef(target);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2
      THEN RAISE EXCEPTION 'Unreviewed catalog definition %',target; END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
REVOKE ALL ON FUNCTION public.dms_four_catalog_next(bigint,bigint,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_catalog_next(bigint,bigint,text) TO authenticated;
COMMIT;
