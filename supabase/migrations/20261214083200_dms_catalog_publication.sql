-- Additive catalog learning. AI Fill proposes. A different authenticated
-- Review principal must reconstruct the same proposal from the original.
-- Neither worker gets table access, a profile-editor grant or a service key.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE TABLE erp_private.dms_catalog_submissions (
  result_id bigint PRIMARY KEY REFERENCES public.dms_ai_extraction_results(id),
  job_id bigint NOT NULL UNIQUE REFERENCES erp_private.dms_pipeline_jobs(id),
  case_id bigint NOT NULL, company_id bigint NOT NULL, branch_id bigint NOT NULL,
  intake_id bigint NOT NULL, source_hash text NOT NULL, source_key text NOT NULL,
  analysis_digest text NOT NULL, proposer bigint NOT NULL, proposal jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  review_operation uuid UNIQUE, review_fence bigint NOT NULL DEFAULT 0,
  review_worker text, review_until timestamptz, reviewer bigint, decided_at timestamptz,
  decision text CHECK (decision IN ('rejected','published','conflict')),
  FOREIGN KEY(case_id,company_id,branch_id) REFERENCES erp_private.dms_pipeline_cases(id,company_id,branch_id),
  CHECK(reviewer IS DISTINCT FROM proposer)
);
CREATE INDEX dms_catalog_ready ON erp_private.dms_catalog_submissions(company_id,branch_id,created_at)
  WHERE decision IS NULL;
CREATE TABLE erp_private.dms_catalog_publications (
  result_id bigint PRIMARY KEY REFERENCES erp_private.dms_catalog_submissions(result_id),
  job_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  case_id bigint NOT NULL, company_id bigint NOT NULL, branch_id bigint NOT NULL,
  intake_id bigint NOT NULL, source_hash text NOT NULL, type_id bigint NOT NULL REFERENCES public.dms_document_types(id),
  profile_revision text NOT NULL, family_key text NOT NULL, layout_key text,
  replay boolean NOT NULL, summary jsonb NOT NULL, tag_ids bigint[] NOT NULL,
  reviewed_by bigint NOT NULL, operation_id uuid NOT NULL UNIQUE, fence bigint NOT NULL,
  qualification_digest text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz, withdrawn_by name, withdrawal_reason text,
  FOREIGN KEY(case_id,company_id,branch_id) REFERENCES erp_private.dms_pipeline_cases(id,company_id,branch_id)
);
CREATE INDEX dms_catalog_by_scope ON erp_private.dms_catalog_publications(company_id,branch_id,type_id)
  WHERE withdrawn_at IS NULL;
ALTER TABLE erp_private.dms_catalog_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_catalog_publications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_catalog_submissions,erp_private.dms_catalog_publications FROM PUBLIC,anon,authenticated,service_role;

-- Never trust a model-supplied assertion of the source, actor or scope.
CREATE FUNCTION erp_private.dms_catalog_source(c erp_private.dms_pipeline_cases,
  p_result bigint,p_job bigint,p_proposer bigint,p_source text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $source$
DECLARE s public.dms_upload_sessions; digest text;
BEGIN
  IF c.source_available IS NOT TRUE OR p_source IS NULL OR
    erp_private.dms_r3_case_context(c)->>'sourceKey' IS DISTINCT FROM p_source THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.dms_upload_sessions u WHERE u.id=c.intake_id AND u.ai_result_id=p_result
    AND u.sha256_hash=c.original_hash AND u.intake_status='review_pending' AND u.discarded_at IS NULL
    AND u.review_status='pending' AND u.approve_run_id IS NULL AND u.batch_draft_operation_id IS NULL
    AND u.duplicate_document_id IS NULL
    AND erp_private.dms_pipeline_open_intake(u,c.company_id,c.branch_id) FOR UPDATE;
  IF NOT FOUND OR erp_private.dms_pipeline_result_proof(s,p_result) IS NOT TRUE
    OR erp_private.dms_intake_agent_has_officer_draft(s.id) IS NOT FALSE THEN RETURN NULL; END IF;
  SELECT a.analysis_digest INTO digest FROM erp_private.f07_intake_analyses a
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(a.result_id,a.upload_session_id)
    JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.claim_at,f.phase,f.source_hash)
      =(p_job,s.id,a.publication_claim_at,'analysis_first',c.original_hash)
    JOIN erp_private.dms_pipeline_jobs j ON (j.id,j.case_id,j.stage_key)=(p_job,c.id,'ai_fill')
    JOIN erp_private.dms_machine_dispatches d ON (d.operation_id,d.company_id,d.branch_id,d.phase,d.original_hash,d.source_key)
      =(j.operation_id,c.company_id,c.branch_id,f.phase,f.source_hash,p_source)
    WHERE a.result_id=p_result AND a.upload_session_id=s.id AND a.actor_id=p_proposer
      AND EXISTS (SELECT FROM erp_private.dms_standing_worker_policies w
        WHERE (w.company_id,w.branch_id,w.source_key,w.worker_actor,w.stage)
          =(c.company_id,c.branch_id,p_source,p_proposer,'ai_fill') AND w.enabled AND w.revoked_at IS NULL)
      AND d.settled_at IS NOT NULL AND r.review_action IS NULL AND r.reviewed_by IS NULL
      AND f.input_digest=r.raw_response_json#>>'{dmsFourFill,firstInputDigest}'
      AND a.source_sha256=c.original_hash AND a.analysis_digest=erp_private.f07_intake_analysis_digest(r)
    FOR SHARE OF f,r,a,d;
  RETURN digest;
END $source$;

-- Catalog work for a held Fill must not advance the filing queue, reset a
-- dispatch or synthesize a normal Review job for an unpinned result.
CREATE FUNCTION public.dms_four_catalog_next(p_company bigint,p_branch bigint,p_worker text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $next$
DECLARE q erp_private.dms_catalog_submissions; c erp_private.dms_pipeline_cases; actor bigint;
BEGIN
  actor:=erp_private.dms_catalog_review_authorize(p_company,p_branch,p_worker);
  IF actor IS NULL OR erp_private.dms_catalog_worker_allowed(p_company,p_branch,'ai_fill') IS NOT TRUE
    THEN RAISE EXCEPTION 'Catalog worker unavailable' USING ERRCODE='42501'; END IF;
  FOR q IN SELECT x.* FROM erp_private.dms_catalog_submissions x
    JOIN erp_private.dms_pipeline_jobs j ON j.id=x.job_id AND j.status='blocked' AND NOT j.effect_pending
    JOIN erp_private.dms_pipeline_cases pc ON pc.id=x.case_id AND pc.result_id IS NULL AND pc.source_available
    JOIN public.dms_upload_sessions s ON s.id=x.intake_id AND s.ai_result_id=x.result_id
    JOIN erp_private.dms_standing_worker_policies w ON (w.company_id,w.branch_id,w.stage,w.worker_actor,w.worker_id,w.source_key)
      =(p_company,p_branch,'review',actor,p_worker,x.source_key) AND w.enabled AND w.revoked_at IS NULL
    WHERE (x.company_id,x.branch_id)=(p_company,p_branch) AND x.proposer<>actor AND x.decision IS NULL
      AND (x.review_until IS NULL OR x.review_until<=clock_timestamp())
      AND NOT EXISTS(SELECT FROM erp_private.dms_pipeline_jobs z WHERE z.case_id=x.case_id
        AND (z.status IN ('pending','retry','processing') OR z.effect_pending))
      AND erp_private.dms_catalog_intake_free(s,NULL) IS TRUE
    ORDER BY x.review_fence,x.created_at LIMIT 16 FOR UPDATE OF x,pc SKIP LOCKED
  LOOP
    SELECT * INTO c FROM erp_private.dms_pipeline_cases WHERE id=q.case_id;
    IF erp_private.dms_catalog_source(c,q.result_id,q.job_id,q.proposer,q.source_key)
      IS DISTINCT FROM q.analysis_digest THEN CONTINUE; END IF;
    UPDATE erp_private.dms_catalog_submissions SET review_operation=gen_random_uuid(),
      review_fence=review_fence+1,review_worker=p_worker,review_until=clock_timestamp()+interval '8 minutes'
      WHERE result_id=q.result_id RETURNING * INTO q;
    RETURN jsonb_build_object('state','claimed','jobId',q.job_id,'operationId',q.review_operation,'fence',q.review_fence,
      'companyId',p_company,'branchId',p_branch,'intakeId',q.intake_id,'resultId',q.result_id,
      'sourceHash',q.source_hash,'proposal',q.proposal);
  END LOOP;
  RETURN '{"state":"idle"}';
END $next$;
-- A held claim is deliberately separate from an document's workflow.
-- The operation nonce is never a substitute for the signed machine identity.
CREATE FUNCTION erp_private.dms_catalog_actor(p_job bigint,p_operation uuid,p_fence bigint,p_stage text)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $actor$
DECLARE q erp_private.dms_catalog_submissions; actor bigint;
BEGIN
  IF p_stage='review' THEN
    SELECT x.* INTO q FROM erp_private.dms_catalog_submissions x
      WHERE (x.job_id,x.review_operation,x.review_fence)=(p_job,p_operation,p_fence);
    IF FOUND THEN
      actor:=erp_private.dms_catalog_review_authorize(q.company_id,q.branch_id,q.review_worker);
      IF actor IS NULL OR actor=q.proposer OR NOT EXISTS (
        SELECT FROM erp_private.dms_catalog_submissions cur
        JOIN erp_private.dms_standing_worker_policies w ON (w.company_id,w.branch_id,w.worker_id,w.worker_actor,w.stage,w.source_key)
          =(cur.company_id,cur.branch_id,cur.review_worker,actor,'review',cur.source_key)
        JOIN erp_private.dms_pipeline_cases c ON c.id=cur.case_id AND c.result_id IS NULL
        JOIN erp_private.dms_pipeline_jobs j ON j.id=cur.job_id AND j.status='blocked' AND NOT j.effect_pending
        WHERE (cur.job_id,cur.review_operation,cur.review_fence)=(p_job,p_operation,p_fence)
          AND cur.review_until>clock_timestamp() AND w.enabled AND w.revoked_at IS NULL
          AND erp_private.dms_r3_case_context(c)->>'sourceKey'=cur.source_key
          AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z WHERE z.case_id=c.id
            AND (z.status IN ('processing','pending','retry') OR z.effect_pending))
        FOR SHARE OF w,j FOR UPDATE OF c,cur)
      THEN RAISE EXCEPTION 'Catalog lease lost' USING ERRCODE='42501'; END IF;
      RETURN actor;
    END IF;
  END IF;
  RETURN erp_private.dms_catalog_authorize(p_job,p_operation,p_fence,p_stage);
END $actor$;

CREATE FUNCTION public.dms_four_catalog_aliases(p_job bigint,p_operation uuid,p_fence bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $hints$
DECLARE j erp_private.dms_pipeline_jobs; st text; hints jsonb;
BEGIN
  SELECT * INTO j FROM erp_private.dms_pipeline_jobs WHERE id=p_job;
  st:=CASE WHEN j.stage_key='ai_fill' AND j.operation_id=p_operation THEN 'ai_fill' ELSE 'review' END;
  IF erp_private.dms_catalog_actor(p_job,p_operation,p_fence,st) IS NULL
    THEN RAISE EXCEPTION 'Invalid catalog claim' USING ERRCODE='42501'; END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(rows) ORDER BY rows."typeId"),'[]') INTO hints
  FROM (SELECT x.type_id AS "typeId",
      coalesce(array_agg(DISTINCT a.alias ORDER BY a.alias) FILTER(WHERE a.alias IS NOT NULL),'{}') AS aliases,
      coalesce(array_agg(DISTINCT x.layout_key ORDER BY x.layout_key) FILTER(WHERE x.layout_key IS NOT NULL),'{}') AS layouts
    FROM erp_private.dms_catalog_publications x
    JOIN public.dms_document_types t ON t.id=x.type_id AND t.is_active AND t.deleted_at IS NULL
    JOIN public.dms_document_categories b ON b.id=t.category_id AND b.is_active AND b.deleted_at IS NULL
    LEFT JOIN erp_private.dms_catalog_aliases a ON a.result_id=x.result_id AND a.type_id=x.type_id
    WHERE (x.company_id,x.branch_id)=(j.company_id,j.branch_id) AND x.withdrawn_at IS NULL
    GROUP BY x.type_id) rows;
  RETURN hints;
END $hints$;

CREATE FUNCTION erp_private.dms_catalog_publish(q erp_private.dms_catalog_submissions,
  p_actor bigint,p_operation uuid,p_fence bigint,p_review_job bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $publish$
DECLARE
  data jsonb:=q.proposal; t public.dms_document_types; detail jsonb; target bigint;
  new_cat boolean; new_type boolean; revision text; replay_needed boolean;
  entry jsonb; label text; k text; family text; prior text; matched bigint;
BEGIN
  LOCK TABLE public.dms_document_categories,public.dms_document_types,erp_private.dms_catalog_aliases
    IN SHARE ROW EXCLUSIVE MODE;
  new_cat:=coalesce(jsonb_typeof(data->'category')='object',false) AND NOT EXISTS(SELECT FROM public.dms_document_categories
    WHERE category_code=data#>>'{category,code}');
  new_type:=coalesce(jsonb_typeof(data->'type')='object',false) AND NOT EXISTS(SELECT FROM public.dms_document_types WHERE type_code=data#>>'{type,code}');
  target:=erp_private.dms_catalog_apply_type(data,p_actor);
  SELECT * INTO STRICT t FROM public.dms_document_types WHERE id=target;
  SELECT suggested_document_type_id,raw_response_json#>>'{dmsFourFill,profileRevision}' INTO STRICT matched,prior
    FROM public.dms_ai_extraction_results WHERE id=q.result_id;
  IF matched IS NOT NULL AND matched<>target AND EXISTS(SELECT FROM public.dms_document_types
    WHERE id=matched AND type_code<>'OTHER') THEN RAISE EXCEPTION 'Conflicting extraction' USING ERRCODE='PT409'; END IF;
  family:=encode(sha256(convert_to(t.type_code,'UTF8')),'hex');
  FOR entry IN SELECT value FROM jsonb_array_elements(data->'aliases') LOOP
    label:=entry#>>'{}'; k:=erp_private.dms_catalog_key(label);
    IF jsonb_typeof(entry)<>'string' OR length(label) NOT BETWEEN 3 AND 96 OR length(k)<2
      OR NOT erp_private.dms_catalog_public_text(label)
      OR EXISTS (SELECT FROM public.dms_document_types u WHERE u.id<>target AND
        k IN (erp_private.dms_catalog_key(u.type_code),erp_private.dms_catalog_key(u.name_en),erp_private.dms_catalog_key(u.name_ar)))
      OR EXISTS(SELECT FROM erp_private.dms_catalog_aliases a WHERE a.alias_key=k AND a.type_id<>target)
      THEN RAISE EXCEPTION 'Alias conflict' USING ERRCODE='PT409'; END IF;
    INSERT INTO erp_private.dms_catalog_aliases(alias_key,alias,type_id,result_id)
      VALUES(k,label,target,q.result_id) ON CONFLICT(alias_key) DO NOTHING;
  END LOOP;

  detail:=erp_private.dms_catalog_apply_fields(data,p_actor,target);
  -- Recompute the actual effective native schema. Never write a fabricated
  -- evaluation, replace a draft, or silently make an approved profile stale.
  revision:=erp_private.dms_four_fill_profile_revision(target);
  IF revision IS NULL THEN RAISE EXCEPTION 'Profile must be requalified' USING ERRCODE='PT409'; END IF;
  replay_needed:=prior IS DISTINCT FROM revision OR matched IS DISTINCT FROM target;
  detail:=detail||jsonb_build_object('typesCreated',new_type::int,'categoriesCreated',new_cat::int,
    'categoryId',t.category_id,'priorProfile',prior,'preparation',jsonb_build_object(
      'schemaHash',erp_private.ai_mod04_type_schema_hash(target),'profile',t.ai_active_preparation_profile,
      'parser','existing_ocr_router','revision',revision));
  INSERT INTO erp_private.dms_catalog_publications(result_id,job_id,case_id,company_id,branch_id,intake_id,source_hash,
    type_id,profile_revision,family_key,layout_key,replay,summary,tag_ids,reviewed_by,operation_id,fence,qualification_digest)
    VALUES(q.result_id,q.job_id,q.case_id,q.company_id,q.branch_id,q.intake_id,q.source_hash,target,
      revision,family,data->>'layout',replay_needed,detail,ARRAY(SELECT value::bigint FROM jsonb_array_elements_text(detail->'tagIds')),
      p_actor,p_operation,p_fence,encode(sha256(convert_to(jsonb_build_array(q.analysis_digest,q.source_hash,
        q.proposer,p_actor,p_review_job,p_operation,p_fence,data,detail)::text,'UTF8')),'hex'));
  RETURN replay_needed;
END $publish$;

CREATE FUNCTION public.dms_four_catalog(p_job bigint,p_operation uuid,p_fence bigint,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $rpc$
DECLARE
  q erp_private.dms_catalog_submissions; c erp_private.dms_pipeline_cases; j erp_private.dms_pipeline_jobs;
  actor bigint; rid bigint; digest text; src text; held boolean; replay_needed boolean; verdict text;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('propose','inspect','activate','reject')
    OR jsonb_typeof(p_data) IS DISTINCT FROM 'object' OR octet_length(p_data::text)>65536
    OR jsonb_typeof(p_data->'resultId') IS DISTINCT FROM 'number' OR p_data->>'resultId' !~ '^[1-9][0-9]{0,17}$'
    OR jsonb_typeof(p_data->'sourceHash') IS DISTINCT FROM 'string' OR p_data->>'sourceHash' !~ '^[a-f0-9]{64}$'
    THEN RAISE EXCEPTION 'Invalid catalog request' USING ERRCODE='22023'; END IF;
  rid:=(p_data->>'resultId')::bigint;
  actor:=erp_private.dms_catalog_actor(p_job,p_operation,p_fence,
    CASE WHEN p_action='propose' THEN 'ai_fill' ELSE 'review' END);
  SELECT * INTO STRICT j FROM erp_private.dms_pipeline_jobs WHERE id=p_job;
  SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=j.case_id FOR UPDATE;
  src:=erp_private.dms_r3_case_context(c)->>'sourceKey';
  held:=j.stage_key='ai_fill' AND p_action<>'propose';
  IF actor IS NULL OR src IS NULL OR c.original_hash IS DISTINCT FROM p_data->>'sourceHash'
    OR (j.stage_key='review' AND (c.result_id IS DISTINCT FROM rid OR j.revision_id<>rid))
    OR erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,'ai_fill') IS NOT TRUE
    THEN RAISE EXCEPTION 'Catalog scope changed' USING ERRCODE='42501'; END IF;

  IF p_action='propose' THEN
    IF p_data-ARRAY['resultId','sourceHash','typeId','category','type','aliases','layout','metadata','tags']<>'{}'::jsonb
      OR NOT p_data ? 'typeId' OR NOT p_data ?| ARRAY['type','aliases','layout','metadata','tags']
      OR EXISTS(SELECT FROM jsonb_each(p_data) e WHERE e.key<>'typeId' AND e.value='null'::jsonb)
      OR (p_data ? 'aliases' AND (jsonb_typeof(p_data->'aliases')<>'array' OR jsonb_array_length(p_data->'aliases')>8))
      OR (p_data ? 'layout' AND (jsonb_typeof(p_data->'layout')<>'string' OR p_data->>'layout' !~ '^[a-f0-9]{64}$'))
      THEN RAISE EXCEPTION 'Invalid catalog proposal' USING ERRCODE='22023'; END IF;
    digest:=erp_private.dms_catalog_source(c,rid,p_job,actor,src);
    IF digest IS NULL THEN RAISE EXCEPTION 'Unverified source' USING ERRCODE='42501'; END IF;
    INSERT INTO erp_private.dms_catalog_submissions(result_id,job_id,case_id,company_id,branch_id,intake_id,
      source_hash,source_key,analysis_digest,proposer,proposal)
      VALUES(rid,p_job,c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash,src,digest,actor,p_data)
      ON CONFLICT(result_id) DO NOTHING;
  END IF;
  SELECT * INTO q FROM erp_private.dms_catalog_submissions x
    WHERE (x.result_id,x.case_id,x.company_id,x.branch_id,x.intake_id,x.source_hash,x.source_key)=
      (rid,c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash,src) FOR UPDATE;
  IF NOT FOUND THEN
    IF p_action='inspect' THEN RETURN '{"state":"idle"}'; END IF;
    RAISE EXCEPTION 'Catalog proposal unavailable' USING ERRCODE='42501';
  END IF;
  IF p_action='propose' THEN
    IF (q.job_id,q.proposer,q.proposal,q.analysis_digest) IS DISTINCT FROM (p_job,actor,p_data,digest)
      THEN RAISE EXCEPTION 'Conflicting proposal' USING ERRCODE='PT409'; END IF;
    RETURN '{"state":"proposed"}';
  END IF;

  IF actor=q.proposer OR (held AND q.job_id<>p_job)
    OR (held AND NOT EXISTS(SELECT FROM public.dms_upload_sessions s WHERE s.id=c.intake_id
       AND erp_private.dms_catalog_intake_free(s,NULL) IS TRUE))
    OR erp_private.dms_catalog_source(c,rid,q.job_id,q.proposer,src) IS DISTINCT FROM q.analysis_digest
    THEN RAISE EXCEPTION 'Catalog proof changed' USING ERRCODE='42501'; END IF;
  IF q.decision IS NOT NULL THEN
    IF q.decision='published' AND p_action='activate' AND p_data=q.proposal THEN
      SELECT replay INTO replay_needed FROM erp_private.dms_catalog_publications
        WHERE result_id=rid AND withdrawn_at IS NULL AND operation_id=p_operation AND reviewed_by=actor;
      IF FOUND THEN RETURN jsonb_build_object('state','published','replay',replay_needed); END IF;
    END IF;
    RETURN '{"state":"held"}';
  END IF;
  IF p_action='inspect' THEN RETURN jsonb_build_object('state','proposed','proposal',q.proposal); END IF;
  IF p_action='reject' THEN verdict:='rejected';
  ELSE
    IF p_data IS DISTINCT FROM q.proposal THEN RAISE EXCEPTION 'Verification differs' USING ERRCODE='PT409'; END IF;
    BEGIN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended('global-approval-publication',0));
      replay_needed:=erp_private.dms_catalog_publish(q,actor,p_operation,p_fence,p_job);
      verdict:='published';
    EXCEPTION WHEN SQLSTATE 'PT409' OR invalid_parameter_value OR unique_violation OR check_violation THEN
      -- Roll back the entire addition, including any parent and audit rows.
      verdict:='conflict';
    END;
  END IF;
  IF (held AND q.review_until<=clock_timestamp()) OR (NOT held AND j.lease_until<=clock_timestamp())
    OR erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,'review') IS NOT TRUE
    THEN RAISE EXCEPTION 'Catalog authority expired' USING ERRCODE='42501'; END IF;
  UPDATE erp_private.dms_catalog_submissions SET reviewer=actor,decided_at=clock_timestamp(),decision=verdict
    WHERE result_id=rid;
  IF verdict='published' THEN RETURN jsonb_build_object('state','published','replay',replay_needed); END IF;
  RETURN '{"state":"held"}';
END $rpc$;

REVOKE ALL ON FUNCTION erp_private.dms_catalog_source(erp_private.dms_pipeline_cases,bigint,bigint,bigint,text),
  erp_private.dms_catalog_publish(erp_private.dms_catalog_submissions,bigint,uuid,bigint,bigint),
  erp_private.dms_catalog_actor(bigint,uuid,bigint,text),
  public.dms_four_catalog_next(bigint,bigint,text),public.dms_four_catalog_aliases(bigint,uuid,bigint),
  public.dms_four_catalog(bigint,uuid,bigint,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_catalog_next(bigint,bigint,text),
  public.dms_four_catalog_aliases(bigint,uuid,bigint),public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)
  TO authenticated;
COMMIT;
