BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Execution selection is separate from standing authority. No worker can
-- create, widen, renew or publish this selection. No active selection is
-- seeded. The opening inventory may be larger than the selected subset.
CREATE TABLE erp_private.dms_r3_batches (
  batch_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint NOT NULL REFERENCES public.branches(id),
  source_key text NOT NULL CHECK (source_key ~ '^[A-Za-z0-9_-]{1,128}$'),
  scope_sha256 text NOT NULL CHECK (scope_sha256 ~ '^[a-f0-9]{64}$'),
  exclusions_sha256 text NOT NULL CHECK (exclusions_sha256 ~ '^[a-f0-9]{64}$'),
  generation text NOT NULL CHECK (generation ~ '^[1-9][0-9]{0,18}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  mode text NOT NULL CHECK (mode IN ('pair','cohort','continuous')),
  -- The full terminal inventory is pinned by manifest_sha256. Only the
  -- selected item and version hashes are needed for indexed admission.
  versions jsonb NOT NULL CHECK (jsonb_typeof(versions)='object'),
  retained jsonb NOT NULL CHECK (jsonb_typeof(retained)='object'),
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (isfinite(valid_from) AND isfinite(valid_until) AND valid_from < valid_until)
);
CREATE UNIQUE INDEX dms_r3_one_batch_per_scope ON erp_private.dms_r3_batches(company_id,branch_id)
 WHERE revoked_at IS NULL;
ALTER TABLE erp_private.dms_r3_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_r3_batches FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.dms_r3_batch_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE total integer;
BEGIN
  IF TG_OP='UPDATE' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    AND to_jsonb(OLD)-'revoked_at'=to_jsonb(NEW)-'revoked_at' THEN
    NEW.revoked_at:=clock_timestamp();
    RETURN NEW;
  END IF;
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Frozen batch is immutable' USING ERRCODE='42501'; END IF;
  IF EXISTS (SELECT FROM jsonb_each(NEW.versions) x
    WHERE x.key !~ '^[a-f0-9]{64}$' OR jsonb_typeof(x.value)<>'string' OR x.value#>>'{}' !~ '^[a-f0-9]{64}$')
  OR EXISTS (SELECT FROM jsonb_each(NEW.retained) x
    WHERE x.key !~ '^[1-9][0-9]{0,18}$' OR jsonb_typeof(x.value)<>'string' OR x.value#>>'{}' !~ '^[a-f0-9]{64}$')
  THEN RAISE EXCEPTION 'Invalid frozen version or retained hash' USING ERRCODE='22023'; END IF;
  SELECT (SELECT count(*) FROM jsonb_each(NEW.versions))+(SELECT count(*) FROM jsonb_each(NEW.retained)) INTO total;
  IF total=0 OR (NEW.mode='pair' AND total<>2) OR (NEW.mode='cohort' AND total>100)
  THEN RAISE EXCEPTION 'Invalid batch size' USING ERRCODE='22023'; END IF;

  -- Never carry a live lease into a different selection. A prior uncertain
  -- operation retains its job and operation UUID, and must be reclaimed.
  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
    WHERE (c.company_id,c.branch_id)=(NEW.company_id,NEW.branch_id) ORDER BY stage_key FOR UPDATE;
  IF NOT EXISTS (SELECT FROM public.branches b WHERE b.id=NEW.branch_id AND b.owner_company_id=NEW.company_id AND b.status='active')
    OR (SELECT count(*) FROM erp_private.dms_pipeline_agent_controls c
      WHERE (c.company_id,c.branch_id)=(NEW.company_id,NEW.branch_id) AND c.paused)<>4
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE (j.company_id,j.branch_id)=(NEW.company_id,NEW.branch_id)
      AND j.status='processing' AND j.lease_until>clock_timestamp())
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs r WHERE (r.company_id,r.branch_id)=(NEW.company_id,NEW.branch_id)
      AND r.status='running' AND r.lease_until>clock_timestamp())
  THEN RAISE EXCEPTION 'Frozen batch requires a paused, drained scope' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dms_r3_batch_guard BEFORE INSERT OR UPDATE OR DELETE ON erp_private.dms_r3_batches
 FOR EACH ROW EXECUTE FUNCTION erp_private.dms_r3_batch_guard();

-- The release lead submits the terminal hashed inventory and an ordered
-- subset. Verify every pair and the full inventory digest before installation.
CREATE FUNCTION erp_private.dms_r3_freeze(
  p_company bigint,p_branch bigint,p_source text,p_scope_sha256 text,p_exclusions_sha256 text,
  p_generation text,p_manifest_sha256 text,p_inventory jsonb,p_selected jsonb,p_retained jsonb,
  p_mode text,p_until timestamptz
) RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE all_items jsonb; checksum text; selected jsonb; answer uuid;
BEGIN
  IF jsonb_typeof(p_inventory) IS DISTINCT FROM 'array' OR jsonb_typeof(p_selected) IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_retained) IS DISTINCT FROM 'object'
    OR EXISTS (SELECT FROM jsonb_array_elements(p_inventory) x
      WHERE NOT COALESCE(jsonb_typeof(x->'itemHash')='string' AND jsonb_typeof(x->'versionHash')='string'
        AND x->>'itemHash' ~ '^[a-f0-9]{64}$' AND x->>'versionHash' ~ '^[a-f0-9]{64}$',false))
  THEN RAISE EXCEPTION 'Invalid inventory' USING ERRCODE='22023'; END IF;
  SELECT coalesce(jsonb_object_agg(x->>'itemHash',x->>'versionHash'),'{}'),
    encode(sha256(convert_to(coalesce(string_agg((x->>'itemHash')||(x->>'versionHash'),'' ORDER BY (x->>'itemHash') COLLATE "C"),''),'UTF8')),'hex')
    INTO all_items,checksum FROM jsonb_array_elements(p_inventory) x;
  IF checksum IS DISTINCT FROM p_manifest_sha256
    OR (SELECT count(*) FROM jsonb_each(all_items))<>jsonb_array_length(p_inventory)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_selected) x WHERE jsonb_typeof(x)<>'string' OR NOT all_items ? (x#>>'{}'))
  THEN RAISE EXCEPTION 'Inventory digest or selection mismatch' USING ERRCODE='22023'; END IF;
  SELECT coalesce(jsonb_object_agg(k,all_items->k),'{}') INTO selected FROM jsonb_array_elements_text(p_selected) k;
  IF (SELECT count(*) FROM jsonb_each(selected))<>jsonb_array_length(p_selected)
  THEN RAISE EXCEPTION 'Repeated item' USING ERRCODE='22023'; END IF;
  INSERT INTO erp_private.dms_r3_batches(company_id,branch_id,source_key,scope_sha256,exclusions_sha256,
    generation,manifest_sha256,versions,retained,mode,valid_until)
    VALUES (p_company,p_branch,p_source,p_scope_sha256,p_exclusions_sha256,p_generation,p_manifest_sha256,
      selected,p_retained,p_mode,p_until) RETURNING batch_id INTO answer;
  RETURN answer;
END $$;

CREATE FUNCTION public.dms_r3_source_authorized(
  p_company bigint,p_branch bigint,p_worker text,p_source text,p_scope_sha256 text,p_exclusions_sha256 text
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (SELECT FROM erp_private.dms_r3_batches b
    JOIN erp_private.dms_pipeline_agent_controls c ON (c.company_id,c.branch_id)=(b.company_id,b.branch_id)
    WHERE (b.company_id,b.branch_id)=(p_company,p_branch) AND c.stage_key='intake' AND c.worker_id=p_worker
      AND b.source_key=p_source AND b.scope_sha256=p_scope_sha256 AND b.exclusions_sha256=p_exclusions_sha256
      AND b.revoked_at IS NULL AND b.valid_from<=clock_timestamp() AND b.valid_until>clock_timestamp()
    FOR SHARE OF b)
$$;
REVOKE ALL ON FUNCTION public.dms_r3_source_authorized(bigint,bigint,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_r3_source_authorized(bigint,bigint,text,text,text,text) TO service_role;

CREATE FUNCTION erp_private.dms_r3_context(
  p_company bigint,p_branch bigint,p_source text,p_item text,p_version text,p_intake bigint,p_hash text
) RETURNS jsonb LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT jsonb_build_object('sourceKey',b.source_key,'batchId',b.batch_id,'mode',b.mode)
    FROM erp_private.dms_r3_batches b
    WHERE (b.company_id,b.branch_id)=(p_company,p_branch) AND b.revoked_at IS NULL
      AND b.valid_from<=clock_timestamp() AND b.valid_until>clock_timestamp()
      AND CASE WHEN p_source IS NULL THEN b.retained->>(p_intake::text)=p_hash
        ELSE b.source_key=p_source AND b.versions->>encode(sha256(convert_to(p_item,'UTF8')),'hex')
          =encode(sha256(convert_to(p_version,'UTF8')),'hex') END
    FOR SHARE OF b
$$;

CREATE FUNCTION erp_private.dms_r3_case_context(c erp_private.dms_pipeline_cases)
RETURNS jsonb LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT erp_private.dms_r3_context(c.company_id,c.branch_id,c.source_binding,c.source_item->>'id',
    c.source_version,c.intake_id,c.original_hash)
  WHERE CASE WHEN c.source_binding IS NULL THEN
    c.source_key='native:'||c.intake_id AND c.source_version=c.original_hash
    ELSE c.source_key=jsonb_build_array(c.source_binding,c.source_item->>'id')::text
      AND c.source_version=c.source_item->>'version' END
$$;

CREATE FUNCTION erp_private.dms_r3_batch_member(p_job bigint)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id
    WHERE j.id=p_job AND erp_private.dms_r3_case_context(c) IS NOT NULL)
$$;

CREATE FUNCTION erp_private.dms_r3_intake_context(p_intake bigint)
RETURNS jsonb LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT erp_private.dms_r3_case_context(c) FROM erp_private.dms_pipeline_cases c
    JOIN public.dms_upload_sessions s ON s.id=c.intake_id AND lower(s.sha256_hash)=c.original_hash
      AND (s.owning_company_id,s.owning_branch_id)=(c.company_id,c.branch_id)
    WHERE c.intake_id=p_intake
$$;

CREATE FUNCTION erp_private.dms_r3_intake_member(p_intake bigint)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT erp_private.dms_r3_intake_context(p_intake) IS NOT NULL
$$;

REVOKE ALL ON FUNCTION erp_private.dms_r3_batch_guard(),
 erp_private.dms_r3_freeze(bigint,bigint,text,text,text,text,text,jsonb,jsonb,jsonb,text,timestamptz),
 erp_private.dms_r3_context(bigint,bigint,text,text,text,bigint,text),
 erp_private.dms_r3_case_context(erp_private.dms_pipeline_cases),
 erp_private.dms_r3_batch_member(bigint),erp_private.dms_r3_intake_context(bigint),
 erp_private.dms_r3_intake_member(bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Keep native locks, schedules, identity checks and ACLs. Change the
-- reviewed predicate in place, rejecting any missing or ambiguous anchor.
DO $patch$
DECLARE step record; original text; changed text; target regprocedure;
  discovery constant text:='dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)';
  inner_discovery regprocedure:=to_regprocedure('erp_private.'||discovery);
BEGIN
  FOR step IN SELECT * FROM (VALUES
    -- Includes retries, upload/recovery, lease validation and paid work.
    ('erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)',
      $a$SELECT CASE$a$,$a$SELECT erp_private.dms_r3_case_context(c) IS NOT NULL AND CASE$a$),
    ('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)',
      $a$AND j.status = 'processing' AND j.attempt >= 5$a$,
      $a$AND j.status = 'processing' AND j.attempt >= 5 AND erp_private.dms_r3_batch_member(j.id)$a$),
    -- Refuse stale callbacks before the superseded/retry mutation.
    ('public.dms_agent_queue_finish(text,bigint,bigint,text,bigint,bigint,bigint,text,jsonb,bigint,bigint,text,text,timestamptz)',
      $a$IF job.status <> 'processing' THEN$a$,
      $a$IF erp_private.dms_r3_case_context(item) IS NULL THEN RETURN false; END IF;
  IF job.status <> 'processing' THEN$a$),
    ('public.dms_four_reconcile_retained(bigint,bigint,text,bigint,uuid,uuid)',
      $a$AND s.id > page.after_id$a$,
      $a$AND s.id > page.after_id
      AND erp_private.dms_r3_context(p_company,p_branch,NULL,NULL,NULL,s.id,lower(s.sha256_hash)) IS NOT NULL$a$),
    ('public.dms_agent_queue_reconcile_intake(bigint,bigint,bigint,bigint,text,text)',
      $a$IF NOT erp_private.dms_pipeline_open_intake(intake, p_company, p_branch)$a$,
      $a$IF erp_private.dms_r3_context(p_company,p_branch,NULL,NULL,NULL,p_intake,lower(intake.sha256_hash)) IS NULL
    OR NOT erp_private.dms_pipeline_open_intake(intake, p_company, p_branch)$a$),
    -- Discovery still stores the full page digest and cursor. The separate
    -- observation ledger retains the complete inventory. Only selected
    -- cases enter the pipeline or change availability during the sweep.
    ('public.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)',
      $a$AND (c.source_key = item_key OR$a$,
      $a$AND erp_private.dms_r3_case_context(c) IS NOT NULL
        AND (c.source_key = item_key OR$a$),
    ('public.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)',
      $a$AND (c.source_available IS DISTINCT FROM$a$,
      $a$AND erp_private.dms_r3_case_context(c) IS NOT NULL
      AND (c.source_available IS DISTINCT FROM$a$),
    ('public.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)',
      $a$seeded := erp_private.dms_pipeline_seed$a$,
      $a$IF erp_private.dms_r3_context(p_company,p_branch,p_source,change->>'id',item_version,NULL,NULL) IS NULL THEN CONTINUE; END IF;
    seeded := erp_private.dms_pipeline_seed$a$),
    ('public.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)',
      $a$AND c.source_available AND c.last_seen_generation < next_inventory_generation$a$,
      $a$AND erp_private.dms_r3_case_context(c) IS NOT NULL
      AND c.source_available AND c.last_seen_generation < next_inventory_generation$a$)
  ) AS edits(signature,anchor,replacement)
  LOOP
    target:=CASE WHEN step.signature='public.'||discovery AND inner_discovery IS NOT NULL
      THEN inner_discovery ELSE step.signature::regprocedure END;
    original:=replace(pg_get_functiondef(target),chr(13)||chr(10),chr(10));
    -- The production catalog adapter wraps the older SQL eligibility
    -- predicate. Guard the outer entry so catalog rechecks cannot bypass it.
    IF step.signature LIKE 'erp_private.dms_pipeline_current_job(%'
      AND position('erp_private.dms_pipeline_current_job_before_catalog(j,c,s)' IN original)>0 THEN
      step.anchor:=$a$IF j.stage_key<>'ai_fill' OR j.revision_id=0 THEN$a$;
      step.replacement:=$a$IF erp_private.dms_r3_case_context(c) IS NULL THEN RETURN false; END IF;
  IF j.stage_key<>'ai_fill' OR j.revision_id=0 THEN$a$;
    END IF;
    IF array_length(string_to_array(original,step.anchor),1) IS DISTINCT FROM 2
      OR position(step.replacement IN original)>0
    THEN RAISE EXCEPTION 'Unreviewed manifest admission dependency %',target; END IF;
    changed:=replace(original,step.anchor,step.replacement);
    EXECUTE changed;
    IF position(step.replacement IN pg_get_functiondef(target))=0
    THEN RAISE EXCEPTION 'Missing manifest gate %',target; END IF;
  END LOOP;
  IF inner_discovery IS NOT NULL THEN
    -- The retained storage-only wrapper performs a separate post-scan
    -- claim. Preserve the wrapper and also fence that secondary path.
    target:=('public.'||discovery)::regprocedure;
    original:=replace(pg_get_functiondef(target),chr(13)||chr(10),chr(10));
    step.anchor:='AND pol.consumed_at IS NULL AND pol.retired_at IS NULL AND pol.control_version=p_control_version';
    IF position('reply:=erp_private.dms_agent_queue_discovery(' IN original)=0
      OR array_length(string_to_array(original,step.anchor),1) IS DISTINCT FROM 2
    THEN RAISE EXCEPTION 'Unreviewed storage-only discovery wrapper'; END IF;
    EXECUTE replace(original,step.anchor,'AND erp_private.dms_r3_case_context(c) IS NOT NULL '||step.anchor);
  END IF;
END $patch$;
NOTIFY pgrst, 'reload schema';
COMMIT;
