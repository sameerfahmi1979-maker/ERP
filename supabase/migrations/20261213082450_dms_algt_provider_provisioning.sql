-- Install only. The database operator must invoke the function separately
-- with the registered source and a stable rollout UUID while all queues are
-- paused. This neither enrolls workers nor grants standing filing authority.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';

CREATE TABLE erp_private.dms_algt_provider_receipts (
  operation_id uuid PRIMARY KEY,
  provider_id bigint NOT NULL UNIQUE,
  provider_revision timestamptz NOT NULL,
  source_hash text NOT NULL UNIQUE CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  binding_hash text NOT NULL CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
  applied_by name NOT NULL DEFAULT session_user,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE erp_private.dms_algt_provider_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_algt_provider_receipts FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_provision_algt_machine_provider(p_source text,p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='5s' AS $fn$
DECLARE
  code constant text:='ALGT_DMS_AUTONOMOUS_BR1';
  model constant text:='gpt-6.1-sol';
  ref constant text:='DMS_ALGT_BR1_PROVIDER_KEY';
  source_hash_value text:=encode(sha256(convert_to(p_source,'UTF8')),'hex');
  bound text;
  receipt erp_private.dms_algt_provider_receipts;
  cfg public.erp_ai_provider_configs;
  replayed boolean;
BEGIN
  IF current_user NOT IN ('postgres','supabase_admin') OR coalesce(auth.jwt(),'{}'::jsonb)<>'{}'::jsonb
     OR current_setting('transaction_isolation')<>'read committed' OR p_operation IS NULL
     OR p_source IS NULL OR p_source !~ '^[A-Za-z0-9_.-]{1,128}$' THEN
    RAISE EXCEPTION 'Private DMS rollout context required' USING ERRCODE='42501';
  END IF;
  SELECT s.binding_sha256 INTO STRICT bound
    FROM erp_private.dms_hr_inventory_sources s
    JOIN erp_private.agent_connections c ON c.id=s.connection_id
    JOIN public.owner_companies o ON o.id=s.company_id AND o.company_code='ALGT' AND o.status='active'
    JOIN public.branches b ON b.owner_company_id=o.id AND b.id=s.intake_branch_id
      AND b.branch_code='BR1' AND b.status='active' AND b.operating_status='active'
    WHERE s.company_id=1 AND s.intake_branch_id=1 AND s.enabled AND s.source_binding_sha256=source_hash_value
      AND s.binding_sha256=encode(sha256(convert_to(concat_ws('|',c.tenant_id,c.client_id,lower(s.site_id),
        c.drive_id,c.source_folder_id,c.index_folder_id,s.pilot_item,s.catalog_item),'UTF8')),'hex')
    FOR SHARE OF s,c,o,b;

  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls
    WHERE company_id=1 AND branch_id=1 ORDER BY stage_key FOR UPDATE;
  IF (SELECT count(DISTINCT stage_key) FROM erp_private.dms_pipeline_agent_controls
        WHERE company_id=1 AND branch_id=1 AND enabled AND paused AND mode='recommend'
          AND stage_key IN ('intake','ai_fill','review','lifecycle'))<>4
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs WHERE company_id=1 AND branch_id=1
      AND status='running' AND (lease_until IS NULL OR lease_until>clock_timestamp()))
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE company_id=1 AND branch_id=1
      AND status='processing' AND (lease_until IS NULL OR lease_until>clock_timestamp())) THEN
    RAISE EXCEPTION 'DMS queues must be paused and drained' USING ERRCODE='42501';
  END IF;

  SELECT * INTO receipt FROM erp_private.dms_algt_provider_receipts WHERE operation_id=p_operation FOR SHARE;
  replayed:=FOUND;
  IF replayed THEN
    IF (receipt.source_hash,receipt.binding_hash) IS DISTINCT FROM (source_hash_value,bound) THEN
      RAISE EXCEPTION 'DMS provider operation scope changed' USING ERRCODE='42501';
    END IF;
    SELECT * INTO STRICT cfg FROM public.erp_ai_provider_configs
      WHERE id=receipt.provider_id AND updated_at=receipt.provider_revision FOR SHARE;
  ELSE
    IF EXISTS (SELECT FROM public.erp_ai_provider_configs WHERE config_code=code OR secret_ref=ref)
       OR EXISTS (SELECT FROM erp_private.dms_machine_provider_bindings
         WHERE (company_id,branch_id,source_key)=(1,1,p_source)) THEN
      RAISE EXCEPTION 'DMS provider or binding already present' USING ERRCODE='23505';
    END IF;
    INSERT INTO public.erp_ai_provider_configs(config_code,provider_name,provider_type,purpose,
      model_id,secret_ref,is_default,is_enabled,is_active,requires_human_review,last_test_status,notes)
    VALUES(code,'ALGT DMS AI Fill and Review','openai','dms',model,ref,false,true,true,false,'not_tested',
      'ALGT BR1 registered HR source, scheduled worker use only. Provider manages spending.')
    RETURNING * INTO cfg;
    PERFORM erp_private.validate_provider_configuration('ai',to_jsonb(cfg));
    INSERT INTO erp_private.dms_machine_provider_bindings(company_id,branch_id,source_key,
      fill_config,review_config,fill_revision,review_revision,enabled)
    VALUES(1,1,p_source,cfg.id,cfg.id,cfg.updated_at,cfg.updated_at,true);
    INSERT INTO erp_private.dms_algt_provider_receipts(operation_id,provider_id,provider_revision,source_hash,binding_hash)
    VALUES(p_operation,cfg.id,cfg.updated_at,source_hash_value,bound);
    INSERT INTO public.audit_logs(owner_company_id,branch_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
    VALUES(1,1,'SETTINGS','erp_ai_provider_configs',cfg.id,code,'create',
      jsonb_build_object('operation_id',p_operation,'operator',session_user,'revision',cfg.workspace_revision,
        'provider_revision',cfg.updated_at,'source_hash',source_hash_value,'roles',jsonb_build_array('ai_fill','review')));
  END IF;
  IF (cfg.config_code,cfg.purpose,cfg.provider_type,cfg.secret_ref,cfg.is_default,cfg.model_id)
       IS DISTINCT FROM (code,'dms'::text,'openai'::text,ref,false,model)
    OR cfg.api_endpoint IS NOT NULL OR cfg.api_version IS NOT NULL
    OR erp_private.dms_autonomous_provider_pair_current(cfg.id,cfg.updated_at,model,cfg.id,cfg.updated_at,model) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM erp_private.dms_machine_provider_bindings
      WHERE (company_id,branch_id,source_key)=(1,1,p_source) AND enabled
        AND (fill_config,review_config,fill_revision,review_revision)=(cfg.id,cfg.id,cfg.updated_at,cfg.updated_at)
      FOR SHARE) THEN
    RAISE EXCEPTION 'DMS provider or binding changed' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('operationId',p_operation,'providerId',cfg.id,'providerRevision',cfg.updated_at,
    'model',cfg.model_id,'replayed',replayed);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'Exact ALGT provider or registered source unavailable' USING ERRCODE='42501';
END;
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_provision_algt_machine_provider(text,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
