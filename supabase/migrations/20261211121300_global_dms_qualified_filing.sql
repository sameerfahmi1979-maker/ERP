-- Keep existing /2 receipts and one-original releases intact. Admit a fresh
-- review only through the scheduled, qualified compare_and_file policy. No
-- grant, policy, enrollment, numbering reservation or dispatch is created here.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';

DO $dependencies$
BEGIN
  IF to_regprocedure('erp_private.ai_mod05_recurring_evaluation_current(bigint,bigint,bigint)') IS NULL
     OR to_regprocedure('erp_private.global_approval_policy(text,bigint,bigint,text,jsonb)') IS NULL
     OR to_regprocedure('erp_private.dms_four_service_case_digest(bigint,bigint,bigint)') IS NULL
     OR to_regclass('erp_private.dms_four_eid_comparison_windows') IS NULL THEN
    RAISE EXCEPTION 'Reconcile native DMS service, retained reservation and recurring Quality migrations first';
  END IF;
END;
$dependencies$;

-- An adapter describes a supported proof, never an entitlement. A family
-- without a reviewed native input builder and comparison cannot be registered
-- by merely changing a document type, policy JSON or a worker setting.
CREATE FUNCTION erp_private.dms_four_service_adapter(p_policy jsonb, p_type_code text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $adapter$
  SELECT a.adapter FROM (VALUES
    ('compare_and_file','EMIRATES_ID','eid-physical-original/1',
     ARRAY['emirates-id/L3','emirates-id/L3-scan','emirates-id/L3-scan-unlinked']::text[])
  ) a(action,type_code,adapter,layouts)
  WHERE p_policy->>'schemaVersion'='dms-service/1'
    AND p_policy->>'subjectLinkMode'='deferred' AND p_policy->>'action'=a.action
    AND p_type_code=a.type_code AND p_policy->>'layout'=ANY(a.layouts)
    AND (p_policy->>'reviewVersion'='dms-intake-review/2'
          AND p_policy->>'authorization' IN ('evaluated_original','qualified_cohort')
      OR p_policy->>'reviewVersion'='dms-intake-review/3'
          AND p_policy->>'authorization'='qualified_cohort')
$adapter$;

-- The issuer does not supply this snapshot. Pin the winning publication on
-- the immutable native service revision. Never adopt a new rule on retry, and
-- never backfill a legacy release with authority it did not have at issuance.
ALTER TABLE erp_private.dms_four_service_policies ADD COLUMN global_filing_policy jsonb;

CREATE FUNCTION erp_private.dms_four_global_filing_policy(p erp_private.dms_four_service_policies)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $resolve$
DECLARE
  code text;
  chosen jsonb;
  pinned jsonb;
BEGIN
  IF (p.policy->>'reviewVersion'='dms-intake-review/3' AND p.policy->>'authorization'='qualified_cohort'
      AND p.policy->'companyId'=to_jsonb(p.company_id) AND p.policy->'branchId'=to_jsonb(p.branch_id)
      AND p.policy->'typeId'=to_jsonb(p.type_id)
      AND p.policy->>'profileRevision' ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT t.type_code INTO code
  FROM public.dms_document_types t
  JOIN public.owner_companies c ON c.id=p.company_id AND c.status='active'
  JOIN public.branches b ON b.id=p.branch_id AND b.owner_company_id=c.id
    AND b.status='active' AND b.operating_status='active'
  WHERE t.id=p.type_id AND t.is_active AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
    AND erp_private.dms_four_service_adapter(p.policy,t.type_code) IS NOT NULL
    AND erp_private.dms_four_fill_profile_revision(t.id)=p.policy->>'profileRevision'
  FOR SHARE OF t,c,b;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- The shared resolver serializes with publication and enforces parent
  -- policies, applicability, conflicts and dates. No guessed confidence or
  -- risk score. Missing material facts and stricter routes remain on hold.
  chosen:=erp_private.global_approval_policy('dms.document.file',p.company_id,p.branch_id,code,
    jsonb_build_object('documentFamily',code,'revision',p.policy->>'profileRevision','exception',false));
  IF (chosen->>'status'='published' AND chosen->>'module'='dms'
      AND chosen->>'action'='dms.document.file' AND chosen->>'subtype'=code
      AND chosen->'companyId'=to_jsonb(p.company_id) AND chosen->'branchId'=to_jsonb(p.branch_id)
      AND chosen->'inheritGlobal'='false'::jsonb AND chosen#>>'{conditions,revision}'=p.policy->>'profileRevision'
      AND chosen->'steps'='[]'::jsonb AND (chosen->>'mode'='automatic'
        OR (chosen->>'mode'='exception_only' AND jsonb_array_length(chosen->'fallback')>0))) IS NOT TRUE
    THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('definition',g.definition,'authorId',g.author_id,'publisherId',g.publisher_id)
    INTO pinned
  FROM erp_private.global_approval_policies g
  JOIN public.user_profiles u ON u.id=g.publisher_id AND u.status='active' AND u.must_change_password IS FALSE
  JOIN auth.users au ON au.id=u.auth_user_id AND au.deleted_at IS NULL
    AND (au.banned_until IS NULL OR au.banned_until<=clock_timestamp())
  JOIN public.user_roles a ON a.user_profile_id=u.id AND a.is_active
    AND a.owner_company_id IS NULL AND a.branch_id IS NULL
  JOIN public.roles r ON r.id=a.role_id AND r.role_code='system_admin' AND r.is_active AND r.is_system_role
  WHERE g.policy_id=(chosen->>'policyId')::uuid AND g.version=(chosen->>'version')::integer
    AND g.definition=chosen AND g.status='published'
    AND g.company_id=p.company_id AND g.branch_id=p.branch_id
    AND g.author_id<>g.publisher_id AND g.publisher_id<>p.worker_actor AND g.author_id<>p.worker_actor
    AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
      WHERE v.assignment_id=a.id AND v.valid_until<=clock_timestamp())
  FOR SHARE OF g,u,au,a,r;
  RETURN pinned;
EXCEPTION WHEN SQLSTATE 'PT409' OR data_exception THEN RETURN NULL;
END;
$resolve$;

-- Check the two independent evaluations both at issuance and again wherever
-- the native service rebuilds its evidence digest (claim, lifecycle, confirm,
-- reservation and finish). The original digest still binds its exact source,
-- review, lifecycle, policy, provider pair, worker and evaluated dataset.
CREATE FUNCTION erp_private.dms_four_qualification_current(p erp_private.dms_four_service_policies)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $current$
DECLARE baseline bigint;
BEGIN
  SELECT ev.id INTO baseline
  FROM public.dms_document_types t
  JOIN erp_private.ai_mod04_profile_revisions pr ON pr.document_type_id=t.id
    AND pr.revision::text=t.ai_active_preparation_profile->>'revision'
    AND pr.profile_hash=t.ai_active_preparation_profile->>'hash'
    AND pr.configuration->>'status'='active'
  JOIN erp_private.ai_mod05_evaluations ev
    ON ev.id=CASE WHEN pr.configuration->>'evaluationReference' ~ '^AI-EV-[0-9]{1,16}$'
      THEN substring(pr.configuration->>'evaluationReference' FROM 7)::bigint END
  WHERE t.id=p.type_id AND t.is_active AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
    AND erp_private.dms_four_service_adapter(p.policy,t.type_code) IS NOT NULL
    AND t.ai_active_preparation_profile->>'status'='active'
    AND erp_private.dms_four_fill_profile_revision(t.id)=p.policy->>'profileRevision'
  FOR SHARE OF t,pr,ev;
  IF NOT FOUND OR p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp()
     OR p.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  IF p.policy->>'authorization'='evaluated_original' THEN RETURN true; END IF;
  IF p.policy->>'reviewVersion'='dms-intake-review/3' AND
       (p.global_filing_policy IS NULL OR p.global_filing_policy IS DISTINCT FROM erp_private.dms_four_global_filing_policy(p))
    THEN RETURN false; END IF;
  RETURN erp_private.ai_mod05_recurring_evaluation_current(baseline,p.company_id,p.branch_id) IS TRUE
    AND erp_private.ai_mod05_recurring_evaluation_current(
      (p.policy->>'evaluationId')::bigint,p.company_id,p.branch_id) IS TRUE;
END;
$current$;

CREATE FUNCTION erp_private.dms_four_check_service_qualification()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $issue$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.global_filing_policy IS DISTINCT FROM OLD.global_filing_policy THEN
      RAISE EXCEPTION 'A new filing publication requires a new service revision' USING ERRCODE='PT409';
    END IF;
    RETURN NEW;
  END IF;
  NEW.global_filing_policy:=erp_private.dms_four_global_filing_policy(NEW);
  IF erp_private.dms_four_qualification_current(NEW) IS NOT TRUE THEN
    RAISE EXCEPTION 'Filing family, active profile or recurring Quality evidence unavailable' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END;
$issue$;

CREATE TRIGGER dms_four_check_service_qualification
BEFORE INSERT OR UPDATE OF global_filing_policy ON erp_private.dms_four_service_policies
FOR EACH ROW EXECUTE FUNCTION erp_private.dms_four_check_service_qualification();

-- A /3 review carries an immutable object identity. Bind it to the retained
-- source, not to a filename or claimant. Existing filters still enforce the
-- appropriate state, extraction, hashes, citations and comparison per consumer.
CREATE FUNCTION erp_private.dms_four_review_source_supported(v erp_private.dms_intake_agent_reviews)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $source$
BEGIN
  IF v.receipt->>'revision'='dms-intake-review/2' THEN RETURN true; END IF;
  IF v.receipt->>'revision' IS DISTINCT FROM 'dms-intake-review/3' THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT FROM erp_private.f07_intake_sources src
    JOIN public.dms_ai_extraction_results r ON r.id=v.result_id AND r.upload_session_id=src.upload_session_id
    JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id AND t.type_code='EMIRATES_ID'
    WHERE src.upload_session_id=v.intake_id AND src.sha256=v.exact_source_sha256
      AND v.receipt->'typeId'=to_jsonb(t.id) AND v.receipt->>'sourceHash'=src.sha256
      AND v.receipt#>>'{sourceObject,id}'=src.object_id::text
      AND v.receipt#>>'{sourceObject,version}'=src.object_version
      AND (v.receipt#>>'{sourceObject,lastModified}')::timestamptz=src.object_updated_at
      AND v.receipt->>'scopedEvidenceProfileRevision'=r.raw_response_json#>>'{dmsFourFill,profileRevision}'
      AND v.receipt->>'scopedEvidenceProfileRevision' ~ '^[a-f0-9]{64}$'
      AND v.receipt->>'eidRoleCitationRevision'='eid-role-citations/1'
      AND v.receipt#>>'{physicalEvidence,revision}'='eid-physical-original/1'
      AND v.receipt#>>'{physicalEvidence,sourceHash}'=src.sha256
      AND v.receipt#>>'{physicalEvidence,fields,emirates_id_number,side}'='front'
      AND jsonb_typeof(v.receipt->'verifiedFields')='array'
      AND v.receipt->'verifiedFields' ? 'emirates_id_number'
  );
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_time_zone_displacement_value THEN
  RETURN false;
END;
$source$;

REVOKE ALL ON FUNCTION erp_private.dms_four_service_adapter(jsonb,text),
  erp_private.dms_four_global_filing_policy(erp_private.dms_four_service_policies),
  erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies),
  erp_private.dms_four_check_service_qualification(),
  erp_private.dms_four_review_source_supported(erp_private.dms_intake_agent_reviews)
  FROM PUBLIC,anon,authenticated,service_role;

-- This is an overlay on the pinned private native release. Reject partial or
-- unknown definitions before replacing any predicate. Keep function identity,
-- execution attributes, owners and grants. Never broaden the legacy enrollment
-- or the pilot issuer. Only a bound recurring lease may build a /3 filing.
DO $patch$
DECLARE
  spec record;
  old pg_catalog.pg_proc;
  changed pg_catalog.pg_proc;
  wanted text;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('erp_private.dms_four_filing_readiness_rows(bigint,bigint,text)'::regprocedure,
     'e78df6cf61c7e3628d91c36718de14b4531c3d3fe87d8746224edd24cccc963c',
     $a$(c.reviewer).receipt->>'revision' = 'dms-intake-review/2'$a$,
     $b$erp_private.dms_four_review_source_supported(c.reviewer)$b$),
    ('erp_private.dms_four_eid_company_comparison(bigint,bigint,bigint,bigint,text,bigint)'::regprocedure,
     '765f1e69b39f725452b4acd86c5bb232f2f1a21c7eeb98434c63828606e674bc',
     $a$review.receipt->>'revision' = 'dms-intake-review/2'$a$,
     $b$erp_private.dms_four_review_source_supported(review)$b$),
    ('erp_private.dms_four_filed_eid_reference(bigint,bigint,bigint)'::regprocedure,
     '7444784e966e72cc8089068c60da5eea0ecbee6be4700e45fa97f4b621ac3ac0',
     $a$review.receipt->>'revision' = 'dms-intake-review/2'$a$,
     $b$erp_private.dms_four_review_source_supported(review)$b$),
    ('erp_private.dms_four_saved_eid_pair_pins(bigint,bigint,bigint,bigint,bigint,bigint,text,bigint)'::regprocedure,
     '87a94a2e293b54814a3f1fe1b8a166a8f2711f76e49ca09c3554c0c0f04443bd',
     $a$review.receipt->>'revision'='dms-intake-review/2'$a$,
     $b$erp_private.dms_four_review_source_supported(review)$b$),
    ('erp_private.dms_retained_eid_original(bigint,bigint,boolean)'::regprocedure,
     '6931e3378d03c92486ca4d8509283e6cae636be67a2bf638bbf0fb147d5346aa',
     $a$v.receipt->>'revision' = 'dms-intake-review/2'$a$,
     $b$erp_private.dms_four_review_source_supported(v)$b$),
    ('erp_private.dms_four_edoc_filing_input(uuid,bigint)'::regprocedure,
     '2cb29ac09c7da406e445c712c4760fcf9f1dcdc3ad5e918f166938d5c1d6fc68',
     $a$review.receipt->>'revision' = 'dms-intake-review/2'$a$,
     $b$erp_private.dms_four_review_source_supported(review)
    AND (review.receipt->>'revision'='dms-intake-review/2' OR EXISTS (
      SELECT FROM erp_private.dms_four_service_bindings b
      JOIN erp_private.dms_four_service_policies p ON p.revision=b.policy_revision
      WHERE b.enrollment_id=item.enrollment_id AND b.case_id=item.case_id AND b.review_id=review.id
        AND p.policy->>'authorization'='qualified_cohort' AND p.policy->>'reviewVersion'=review.receipt->>'revision'
        AND erp_private.dms_four_qualification_current(p)
    ))$b$),
    ('erp_private.dms_four_service_case_digest(bigint,bigint,bigint)'::regprocedure,
     'e0dcd0017364a2ce6920212346f82d9b3cb80c87cce8cb34a146b388f65a260c',
     $a$WHERE p.revision=p_revision AND p.revoked_at IS NULL$a$,
     $b$WHERE p.revision=p_revision AND p.revoked_at IS NULL
      AND erp_private.dms_four_qualification_current(p)
      AND erp_private.dms_four_review_source_supported(v)$b$),
    ('erp_private.dms_four_filing_claim_before_issuer(bigint,bigint,text,bigint,uuid,uuid,text)'::regprocedure,
     '9c6889b7d96374afb06feac54df65eb26ed13b26117e1428fdc3d5247390872b',
     $a$RETURN jsonb_build_object('operationId', item.operation_id$a$,
     $b$IF release_facts->>'reviewRevision'='dms-intake-review/3' THEN
    SELECT release_facts || jsonb_build_object('serviceContract',jsonb_build_object(
      'adapter',erp_private.dms_four_service_adapter(p.policy,t.type_code),
      'action',p.policy->>'action','typeCode',t.type_code,'authorization',p.policy->>'authorization',
      'policyRevision',p.revision,'companyId',p.company_id,'branchId',p.branch_id,'worker',p.worker_id,
      'runId',item.run_id,'controlVersion',item.control_version,'profileRevision',item.profile_revision,
      'sourceHash',item.original_hash,'intakeId',item.intake_id,'resultId',item.result_id,'typeId',item.type_id))
    INTO STRICT release_facts
    FROM erp_private.dms_four_service_bindings b
    JOIN erp_private.dms_four_service_policies p ON p.revision=b.policy_revision
    JOIN public.dms_document_types t ON t.id=p.type_id
    WHERE b.enrollment_id=permit.id AND b.case_id=item.case_id AND b.evidence_digest=permit.release_digest
      AND p.policy->>'authorization'='qualified_cohort' AND p.policy->>'reviewVersion'='dms-intake-review/3'
      AND erp_private.dms_four_qualification_current(p);
  END IF;
  RETURN jsonb_build_object('operationId', item.operation_id$b$)
  ) AS patches(proc_id,body_hash,needle,replacement)
  LOOP
    SELECT * INTO STRICT old FROM pg_catalog.pg_proc WHERE oid=spec.proc_id;
    IF old.proowner<>current_user::regrole OR old.pronamespace<>'erp_private'::regnamespace
       OR NOT coalesce(old.proconfig @> ARRAY['search_path=""'],false)
       OR EXISTS(SELECT FROM aclexplode(coalesce(old.proacl,acldefault('f',old.proowner))) g
                 WHERE g.grantee<>old.proowner)
       OR encode(sha256(convert_to(replace(old.prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex')<>spec.body_hash
       OR cardinality(string_to_array(old.prosrc,spec.needle))<>2 THEN
      RAISE EXCEPTION 'Reconcile native filing contract for %',old.proname;
    END IF;
    wanted:=replace(old.prosrc,spec.needle,spec.replacement);
    EXECUTE replace(pg_get_functiondef(old.oid),spec.needle,spec.replacement);
    SELECT * INTO STRICT changed FROM pg_catalog.pg_proc WHERE oid=old.oid;
    IF (changed.prosrc,changed.proowner,changed.proacl,changed.proconfig,changed.prosecdef,changed.provolatile)
      IS DISTINCT FROM (wanted,old.proowner,old.proacl,old.proconfig,old.prosecdef,old.provolatile) THEN
      RAISE EXCEPTION 'Unexpected native filing contract change for %',old.proname;
    END IF;
  END LOOP;
END;
$patch$;
COMMIT;
