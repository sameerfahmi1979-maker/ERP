const assert = require('node:assert/strict');

module.exports = async ({db,scalar,tick,status,bind,sql}) => {
  const cursor = tail => "UPDATE erp_private.dms_pipeline_source_checkpoints SET checkpoint=jsonb_set(checkpoint,'{deltaCursor}',to_jsonb('https://graph.microsoft.com/v1.0/drives/drive/items/root/delta" + tail + "'::text))";
  const identical = "UPDATE proof SET receipts=(SELECT jsonb_object_agg(key,pg_temp.h('one-report')) FROM jsonb_object_keys(receipts) key)";
  const isolated = async fn => {
    await db.exec('BEGIN');
    try { await fn(); } finally { await db.exec('ROLLBACK'); }
  };
  // Demonstrate both original gaps before applying the exact proposed SQL.
  await isolated(async () => {
    await db.exec(cursor('?$skiptoken=next') + ';' + identical + ';' + bind);
    assert.equal(await scalar(tick),'continuous');
  });
  await db.exec(sql('20261215164000'));
  for (const role of ['anon','authenticated','service_role']) {
    for (const name of ['receipts_valid(jsonb)','release_bound(erp_private.dms_continuous_rollouts)',
      'bind_release(uuid,text,text,jsonb,jsonb,jsonb)','evaluate(uuid)','tick(uuid)','status(uuid)']) {
      assert.equal(await scalar("SELECT has_function_privilege('" + role + "','erp_private.dms_rollout_" + name + "','EXECUTE')"), false);
    }
  }
  assert.equal((await scalar(status)).releaseBound,true);
  await isolated(async () => {
    await db.exec("CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '50000000-0000-0000-0000-000000000001'::uuid $$");
    await assert.rejects(db.exec(bind), /Deployment owner required/);
  });
  for (const fault of [
    identical,
    "UPDATE proof SET receipts=jsonb_set(receipts,'{A01}',to_jsonb(repeat('0',64)))",
    "UPDATE proof SET receipts=jsonb_set(receipts,'{A03}',to_jsonb(repeat('b',64)))",
    "UPDATE proof SET receipts=jsonb_set(receipts,'{A03}','null')",
    "UPDATE proof SET receipts=(receipts-'A21') || jsonb_build_object('A22',pg_temp.h('other'))",
    "UPDATE proof SET receipts=(receipts-'R05') || jsonb_build_object('R06',pg_temp.h('other'))",
    "UPDATE proof SET receipts=receipts-'B01-isolated'",
    "UPDATE proof SET receipts=receipts-'rollback'",
    "UPDATE proof SET receipts='[]'"
  ]) await isolated(async () => {
    await db.exec(fault);
    await assert.rejects(db.exec(bind), /missing release evidence/);
  });
  for (const fault of [
    "UPDATE erp_private.dms_continuous_rollouts SET release_receipts=jsonb_set(release_receipts,'{R04}',to_jsonb(pg_temp.h('drift')))",
    "DELETE FROM public.audit_log WHERE action='dms.continuous.release_bound'",
    ...['sourceManifest','registration','controls','receipts'].map(key =>
      "UPDATE public.audit_log SET details=details-'" + key + "' WHERE action='dms.continuous.release_bound'"),
    identical + ";UPDATE erp_private.dms_continuous_rollouts SET release_receipts=(SELECT receipts FROM proof);UPDATE public.audit_log SET details=jsonb_set(details,'{receipts}',(SELECT receipts FROM proof))"
  ]) await isolated(async () => {
    await db.exec(fault);
    assert.equal((await scalar(status)).releaseBound,false);
    assert.equal(await scalar(tick),'release_evidence');
  });
  for (const tail of ['?$skiptoken=next','?skipToken=next','?%24top=12&%24SkIpToKeN=next','?$SKIPTOKEN=x&$select=id']) {
    await isolated(async () => {
      await db.exec(cursor(tail));
      assert.equal(await scalar(tick),'source_cursor');
      assert.equal(await scalar("SELECT mode FROM erp_private.dms_r3_batches WHERE revoked_at IS NULL"),'cohort');
    });
  }
  for (const tail of ['?token=opaque%26skiptoken%3Da','?%24deltatoken=ok','?$top=2&$deltaToken=ok',"(token=''ok'')"]) {
    await isolated(async () => {
      await db.exec(cursor(tail) + ";UPDATE proof SET receipts=jsonb_set(receipts,'{A02}',receipts->'A03');"+bind);
      assert.equal((await scalar(status)).releaseBound,true);
      assert.equal(await scalar(tick),'continuous');
      assert.equal(await scalar("SELECT checkpoint->>'deltaCursor' FROM erp_private.dms_pipeline_source_checkpoints"),
        'https://graph.microsoft.com/v1.0/drives/drive/items/root/delta' + tail.replaceAll("''","'"));
    });
  }
  console.log('Rollout integrity passed: paging, retained cursor, owner and role denial, attestation drift, invalid and shared hashes');
};
