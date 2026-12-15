-- R4. Record only exact, independently reconstructed activation attempts.
-- No RPC, source text, credentials, worker enablement or grants. Restore the
-- prior publication routine only after stopping the R4 writer. Retain proofs.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE TABLE erp_private.dms_catalog_witnesses (
  result_id bigint PRIMARY KEY REFERENCES erp_private.dms_catalog_submissions(result_id),
  company_id bigint NOT NULL, branch_id bigint NOT NULL, source_key text NOT NULL,
  item_digest text NOT NULL, source_hash text NOT NULL, evidence_key text NOT NULL,
  analysis_digest text NOT NULL, proposal_digest text NOT NULL,
  actor_id bigint NOT NULL, operation_id uuid NOT NULL UNIQUE, fence bigint NOT NULL,
  category_code text NOT NULL, type_code text NOT NULL, identities text[] NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (evidence_key ~ '^[a-f0-9]{64}$' AND evidence_key<>source_hash)
);
CREATE INDEX dms_catalog_witness_group ON erp_private.dms_catalog_witnesses
  (company_id,branch_id,source_key,category_code,observed_at);
ALTER TABLE erp_private.dms_catalog_witnesses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_catalog_witnesses FROM PUBLIC,anon,authenticated,service_role;

-- A lookalike must share a subject or form and a corroborating role. It
-- must differ in business purpose, not merely by spelling or by layout.
-- For a composed meaning require a competing role of the same data type.
CREATE FUNCTION erp_private.dms_catalog_contrast(
  a text, b text, fields_a jsonb, fields_b jsonb, new_family boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $contrast$
  SELECT (
    (CASE WHEN a=b THEN NOT new_family
      ELSE (new_family
        AND (split_part(a,'_',1)=split_part(b,'_',1) OR split_part(a,'_',-1)=split_part(b,'_',-1))
        AND regexp_replace(a,'_(CERTIFICATE|REPORT|FORM|LETTER|NOTE|RECORD)$','') <>
            regexp_replace(b,'_(CERTIFICATE|REPORT|FORM|LETTER|NOTE|RECORD)$','')
        AND EXISTS (SELECT FROM jsonb_array_elements(fields_a) x,jsonb_array_elements(fields_b) y
          WHERE x->>'code'=y->>'code' AND x->>'fieldType'=y->>'fieldType')
      ) END)
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(fields_a) f
      WHERE f#>>'{policy,revision}'='composed/1'
        AND (EXISTS (SELECT FROM jsonb_array_elements(fields_b) y WHERE y->>'code'=f->>'code')
          OR NOT EXISTS (SELECT FROM jsonb_array_elements(fields_b) y
            WHERE y->>'fieldType'=f->>'fieldType' AND y->>'code'<>f->>'code')))
  ) IS TRUE
$contrast$;

CREATE FUNCTION erp_private.dms_catalog_qualify(
  q erp_private.dms_catalog_submissions,p_actor bigint,p_operation uuid,p_fence bigint,new_family boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $guard$
DECLARE
  data jsonb:=q.proposal; code text:=data#>>'{type,code}'; cat text:=data#>>'{type,categoryCode}';
  en text:=data#>>'{type,nameEn}'; ar text:=data#>>'{type,nameAr}';
  keys text[]; composed jsonb; proof jsonb; candidate record;
  item text; signature text:=encode(sha256(convert_to(data::text,'UTF8')),'hex');
  positives bigint[]:='{}'; items text[]:='{}'; hashes text[]:='{}'; references_seen text[]:='{}';
  negative bigint; detail jsonb:='{"version":"catalog/4.1","mode":"controlled"}';
  needs_proof boolean;
BEGIN
  IF p_actor IS NULL OR q.proposer=p_actor OR q.decision IS NOT NULL
    OR q.review_operation IS DISTINCT FROM p_operation OR q.review_fence IS DISTINCT FROM p_fence
    OR q.catalog_source_reads IS DISTINCT FROM 2 OR (q.review_until>clock_timestamp()) IS NOT TRUE
  THEN RAISE EXCEPTION 'Independent catalog lease required' USING ERRCODE='42501'; END IF;
  IF code IS NULL THEN
    SELECT t.type_code,b.category_code,t.name_en,t.name_ar INTO STRICT code,cat,en,ar
    FROM public.dms_document_types t JOIN public.dms_document_categories b ON t.category_id=b.id
    WHERE t.id=(data->>'typeId')::bigint;
  END IF;
  -- A conflicting Fill result cannot become corroboration for another
  -- submission merely because this one has not yet reached the writer.
  IF EXISTS (SELECT FROM public.dms_ai_extraction_results r
    JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id
    WHERE r.id=q.result_id AND t.type_code NOT IN ('OTHER',code))
  THEN RAISE EXCEPTION 'Conflicting extraction' USING ERRCODE='PT409'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(data->'metadata') f
    WHERE f-'order' IS DISTINCT FROM erp_private.dms_catalog_field_template(f->>'code'))
  THEN RAISE EXCEPTION 'Unregistered field evidence' USING ERRCODE='22023'; END IF;
  SELECT coalesce(jsonb_agg(f-'order' ORDER BY f->>'code'),'[]') INTO composed
    FROM jsonb_array_elements(data->'metadata') f WHERE f#>>'{policy,revision}'='composed/1';
  needs_proof:=new_family OR composed<>'[]'::jsonb;
  IF (jsonb_typeof(data->'evidenceKey')='string' AND data->>'evidenceKey'~'^[a-f0-9]{64}$'
    AND data->>'evidenceKey'<>q.source_hash AND data->>'layout'~'^[a-f0-9]{64}$') IS NOT TRUE
  THEN RETURN CASE WHEN needs_proof THEN NULL ELSE detail END; END IF;

  SELECT array_agg(DISTINCT erp_private.dms_catalog_key(v)) INTO keys
  FROM unnest(ARRAY[code,en,ar]||ARRAY(SELECT jsonb_array_elements_text(data->'aliases'))) names(v)
  WHERE nullif(erp_private.dms_catalog_key(v),'') IS NOT NULL;
  SELECT encode(sha256(convert_to(c.source_key,'UTF8')),'hex') INTO STRICT item
  FROM erp_private.dms_pipeline_cases c
  WHERE (c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash)=
    (q.case_id,q.company_id,q.branch_id,q.intake_id,q.source_hash) AND c.source_available;

  INSERT INTO erp_private.dms_catalog_witnesses(result_id,company_id,branch_id,source_key,item_digest,
    source_hash,evidence_key,analysis_digest,proposal_digest,actor_id,operation_id,fence,category_code,type_code,identities)
  VALUES(q.result_id,q.company_id,q.branch_id,q.source_key,item,q.source_hash,data->>'evidenceKey',
    q.analysis_digest,signature,p_actor,p_operation,p_fence,cat,code,keys)
  ON CONFLICT(result_id) DO NOTHING;
  IF FOUND THEN
    -- Wake only qualifying waits in this organization and semantic group.
    -- Retrying an existing witness cannot wake its peers in a loop.
    UPDATE erp_private.dms_catalog_submissions s SET retry_at=clock_timestamp()
      FROM erp_private.dms_catalog_witnesses w
      WHERE w.result_id=s.result_id AND w.result_id<>q.result_id AND s.decision IS NULL
        AND s.retry_at='infinity'::timestamptz
        AND (w.company_id,w.branch_id,w.source_key,w.category_code)=(q.company_id,q.branch_id,q.source_key,cat)
        AND (w.type_code=code OR erp_private.dms_catalog_contrast(w.type_code,code,
          s.proposal->'metadata',data->'metadata',s.proposal ? 'type'));
  ELSIF NOT EXISTS (SELECT FROM erp_private.dms_catalog_witnesses w WHERE w.result_id=q.result_id
    AND (w.item_digest,w.source_hash,w.analysis_digest,w.proposal_digest,w.category_code,w.type_code)=
      (item,q.source_hash,q.analysis_digest,signature,cat,code)) THEN
    RAISE EXCEPTION 'Catalog evidence changed' USING ERRCODE='PT409';
  END IF;
  IF NOT needs_proof THEN RETURN detail; END IF;

  -- Exclude stale, withdrawn, changed, conflicting or different-scope sources.
  -- The first two eligible items fix the matching definition. A third must
  -- reproduce it independently. No count is taken from a caller-supplied flag.
  FOR candidate IN
    SELECT w.*,s.proposal AS payload,s.decision,c AS source_case,s.job_id,s.proposer
    FROM erp_private.dms_catalog_witnesses w
    JOIN erp_private.dms_catalog_submissions s ON (s.result_id,s.company_id,s.branch_id,s.source_key)=
      (w.result_id,w.company_id,w.branch_id,w.source_key)
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.intake_id,c.company_id,c.branch_id,c.original_hash)=
      (s.case_id,s.intake_id,w.company_id,w.branch_id,w.source_hash)
    WHERE (w.company_id,w.branch_id,w.source_key)=(q.company_id,q.branch_id,q.source_key)
      AND (w.identities && keys OR (w.category_code=cat
        AND erp_private.dms_catalog_contrast(code,w.type_code,data->'metadata',
          s.proposal->'metadata',new_family)))
      AND c.source_available AND w.actor_id<>s.proposer AND w.analysis_digest=s.analysis_digest
      AND w.item_digest=encode(sha256(convert_to(c.source_key,'UTF8')),'hex')
      AND w.proposal_digest=encode(sha256(convert_to(s.proposal::text,'UTF8')),'hex')
      AND NOT EXISTS(SELECT FROM erp_private.dms_catalog_publications p
                     WHERE p.result_id=s.result_id AND p.withdrawn_at IS NOT NULL)
    -- A concurrent lease may already own a peer row while waiting on the
    -- writer lock. Retry the transaction instead of skipping a contradiction.
    ORDER BY w.observed_at,w.result_id FOR SHARE OF c,w,s NOWAIT
  LOOP
    IF erp_private.dms_catalog_source(candidate.source_case,candidate.result_id,candidate.job_id,
      candidate.proposer,candidate.source_key) IS DISTINCT FROM candidate.analysis_digest THEN CONTINUE; END IF;
    -- A historical proposal for a newly created type is a different
    -- schema generation from a later extension of the registered type.
    CONTINUE WHEN candidate.type_code=code AND
      (candidate.payload ? 'type') IS DISTINCT FROM (data ? 'type');
    IF candidate.identities && keys THEN
      IF candidate.type_code<>code OR candidate.category_code<>cat
        OR candidate.decision IN ('conflict','rejected')
        OR candidate.payload->'type' IS DISTINCT FROM data->'type'
        OR candidate.payload->'category' IS DISTINCT FROM data->'category'
        OR EXISTS(SELECT FROM jsonb_array_elements(composed) f,jsonb_array_elements(candidate.payload->'metadata') g
          WHERE f->>'code'=g->>'code' AND f<>g-'order')
      THEN RETURN NULL; END IF;
    END IF;
    CONTINUE WHEN candidate.decision IS NOT NULL AND candidate.decision<>'published';
    CONTINUE WHEN candidate.item_digest=ANY(items) OR candidate.source_hash=ANY(hashes)
      OR candidate.evidence_key=ANY(references_seen);
    IF candidate.type_code=code AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(composed) f WHERE NOT EXISTS (
        SELECT FROM jsonb_array_elements(candidate.payload->'metadata') g WHERE g-'order'=f))
    THEN
      CONTINUE WHEN cardinality(positives)>=3;
      positives:=array_append(positives,candidate.result_id);
    ELSIF negative IS NULL AND erp_private.dms_catalog_contrast(code,candidate.type_code,
        data->'metadata',candidate.payload->'metadata',new_family) THEN
      negative:=candidate.result_id;
    ELSE CONTINUE;
    END IF;
    items:=array_append(items,candidate.item_digest);
    hashes:=array_append(hashes,candidate.source_hash);
    references_seen:=array_append(references_seen,candidate.evidence_key);
  END LOOP;
  IF cardinality(positives)<>3 OR negative IS NULL THEN RETURN NULL; END IF;
  SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(w.result_id,w.item_digest,w.source_hash,
    w.evidence_key,w.analysis_digest,w.proposal_digest,w.operation_id,w.fence) ORDER BY w.result_id)::text,
    'UTF8')),'hex') INTO signature FROM erp_private.dms_catalog_witnesses w
    WHERE w.result_id=ANY(array_append(positives,negative));
  proof:=jsonb_build_object('mode','independent','minimumMatches',2,'matches',positives[1:2],
    'holdout',positives[3],'negative',negative,'digest',signature);
  RETURN detail||proof;
END $guard$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_contrast(text,text,jsonb,jsonb,boolean),
  erp_private.dms_catalog_qualify(erp_private.dms_catalog_submissions,bigint,uuid,bigint,boolean)
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve native type/alias collision checks, profile pins, replay detection,
-- and withdrawal lineage. The qualification enters the existing receipt hash.
DO $patch$
DECLARE body text; edit record;
BEGIN
  body:=pg_get_functiondef('erp_private.dms_catalog_publish(erp_private.dms_catalog_submissions,bigint,uuid,bigint,bigint)'::regprocedure);
  FOR edit IN SELECT * FROM (VALUES
    ('data jsonb:=q.proposal;', 'qualification jsonb; data jsonb:=q.proposal;'),
    ('target:=erp_private.dms_catalog_apply_type(data,p_actor);',
     $a$qualification:=erp_private.dms_catalog_qualify(q,p_actor,p_operation,p_fence,new_type);
  IF qualification IS NULL THEN RETURN NULL; END IF;
  target:=erp_private.dms_catalog_apply_type(data,p_actor);$a$),
    ('detail:=erp_private.dms_catalog_apply_fields(data,p_actor,target);',
     $a$detail:=erp_private.dms_catalog_apply_fields(data,p_actor,target)
    ||jsonb_build_object('qualification',qualification);$a$)
  ) AS changes(anchor,replacement) LOOP
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2
      THEN RAISE EXCEPTION 'Reconcile prior catalog publication contract'; END IF;
    body:=replace(body,edit.anchor,edit.replacement);
  END LOOP;
  EXECUTE body;
END $patch$;
COMMIT;
