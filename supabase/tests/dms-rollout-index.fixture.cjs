// Called in the isolated native rollout fixture before the exception migration.
const assert = require('node:assert/strict');
module.exports = async ({ db, sql, scalar, finish }) => {
  await db.exec(`
    ALTER TABLE public.dms_documents ADD document_type_id bigint DEFAULT 7, ADD superseded_by_document_id bigint;
    CREATE TABLE erp_private.dms_index_confirmed_pilot_renewals(predecessor_number text,successor_number text,successor_is_active boolean);
    ALTER TABLE erp_private.dms_index_confirmed_pilot_source ADD company_id bigint DEFAULT 9101, ADD branch_id bigint DEFAULT 9111,
      ADD connection_id uuid, ADD item text DEFAULT 'one', ADD version text DEFAULT 'c:v1', ADD outcome text DEFAULT 'filed',
      ADD confirmed_at timestamptz DEFAULT now();
    UPDATE erp_private.dms_index_confirmed_pilot_source SET connection_id=(SELECT connection_id FROM erp_private.dms_hr_inventory_sources);
    ALTER TABLE erp_private.dms_r3_exact_aliases ADD company_id bigint, ADD branch_id bigint, ADD match_kind text,
      ADD canonical_intake bigint, ADD original_hash text;
    CREATE TABLE erp_private.dms_index_r3_aliases(case_id bigint,job_id bigint,connection_id uuid,company_id bigint,
      branch_id bigint,item text,version text,source_sha256 text,document_no text,confirmed_at timestamptz);
  `);
  await db.exec(sql('20261214112800'));
  await db.exec("BEGIN; UPDATE erp_private.dms_index_confirmed_pilot_source SET branch_id=9112;" + finish);
  assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),'measured_outcomes');
  await db.exec('ROLLBACK');
  await db.exec(`
    BEGIN;
    UPDATE public.dms_documents SET status='superseded', is_archived=true,superseded_by_document_id=52 WHERE id=51;
    INSERT INTO public.dms_documents VALUES (52,'NEXT',11,9101,9111,'active',false,NULL);
    INSERT INTO public.dms_document_files VALUES (62,52,11,pg_temp.h('next'),100,'original',NULL,'verified');
    INSERT INTO erp_private.dms_index_confirmed_pilot_renewals VALUES ('NEW','NEXT',true);
  `);
  const witness = `SELECT erp_private.dms_rollout_index_state(9101,9111,51,pg_temp.h('current'),
    jsonb_build_array(jsonb_build_object('dms_document_number','NEXT','content_sha256',pg_temp.h('next'),
      'source_state','present','processing_status','complete','outcome','filed')),
    '[{"predecessor_document_number":"NEW","successor_document_number":"NEXT"}]')`;
  assert.equal(await scalar(witness),'superseded');
  assert.equal(await scalar(witness.replace('9111','9112')),null);
  assert.equal(await scalar(witness.replace("pg_temp.h('next')","pg_temp.h('wrong')")),null);
  await db.exec('DELETE FROM erp_private.dms_index_confirmed_pilot_renewals');
  assert.equal(await scalar(witness),null);
  await db.exec('ROLLBACK');
};
