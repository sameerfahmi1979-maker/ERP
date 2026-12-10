-- Run as the release owner before installation and again after rollback.
-- Every column must be true. Read-only catalog checks only.
WITH expected(signature,source_sha256) AS (VALUES
  ('erp_private.dms_retained_eid_original(bigint,bigint,boolean)',
   '64ed2be0cb90bc4335f76b82140228a70e06578a68dc52d5657d6e7f5bbdc930'),
  ('erp_private.dms_four_filing_evidence(erp_private.dms_four_filing_actions,jsonb,text)',
   'db978bd06a0608227a7dbb22f47f48e3f25bc35a4b014fccbf729e364807b0b1')
), native AS (
  SELECT x.*,p.oid,p.prosrc,p.prosecdef,p.proowner,p.proacl,p.proconfig,p.provolatile,p.prolang
  FROM expected x LEFT JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(x.signature)
)
SELECT
  count(oid)=2 AND bool_and(encode(sha256(convert_to(prosrc,'UTF8')),'hex')=source_sha256)
    AS native_sources_match,
  count(oid)=2 AND bool_and(proowner=current_user::regrole AND NOT prosecdef AND provolatile='v'
    AND prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql')
    AND coalesce(proconfig @> ARRAY['search_path=""'],false)
    AND NOT EXISTS (SELECT FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) g
                    WHERE g.grantee<>proowner)) AS native_invokers_private,
  to_regprocedure('erp_private.dms_four_exact_original_match(bigint,bigint,text,bigint,bigint)') IS NOT NULL
  AND to_regprocedure('erp_private.dms_four_service_case_digest(bigint,bigint,bigint)') IS NOT NULL
  AND to_regprocedure('erp_private.dms_four_filing_action_current(uuid,bigint)') IS NOT NULL
  AND to_regprocedure('erp_private.dms_four_eid_company_comparison(bigint,bigint,bigint,bigint,text,bigint)') IS NOT NULL
  AND to_regclass('erp_private.dms_four_service_bindings') IS NOT NULL
  AND to_regclass('erp_private.dms_four_service_policies') IS NOT NULL AS releases_present,
  to_regprocedure('erp_private.dms_four_reserved_eid_comparison(erp_private.dms_four_filing_actions,jsonb,text)') IS NULL
  AND to_regclass('erp_private.dms_four_eid_comparison_windows') IS NULL AS helper_absent
FROM native;
