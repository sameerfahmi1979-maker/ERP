// Run from dms-r3-renewal-evidence.fixture.cjs in its transient PGlite database.
// Join the actual F07 commit and F10 capture/authority functions. Only the
// surrounding Auth, grant, approval and upload records are synthetic.
const assert = require('node:assert/strict');

module.exports = async ({db, sql, finish, offsets}) => {
  const query = async text => (await db.query(text)).rows;
  await db.exec(`
    BEGIN;
    DROP TRIGGER qa_capture ON erp_private.f07_renewal_receipts;
    ALTER TABLE erp_private.notification_events
      ADD id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, ADD UNIQUE(event_key),
      ADD source_table text, ADD source_id bigint, ADD event_type text, ADD actor_id bigint,
      ADD source_snapshot jsonb, ADD resolved_at timestamptz;
    CREATE TABLE erp_private.notification_event_recipients(
      event_id bigint REFERENCES erp_private.notification_events, profile_id bigint,
      PRIMARY KEY(event_id,profile_id));
    ALTER TABLE public.user_profiles ADD status text DEFAULT 'active',
      ADD must_change_password boolean DEFAULT false, ADD auth_user_id uuid DEFAULT gen_random_uuid();
    CREATE TABLE auth.users AS SELECT auth_user_id AS id, NULL::timestamptz AS deleted_at,
      NULL::timestamptz AS banned_until FROM public.user_profiles;
    ALTER TABLE erp_private.dms_standing_worker_policies
      ADD filing_notice_officer_id bigint DEFAULT 2, ADD max_sensitivity text DEFAULT 'hr',
      ADD valid_from timestamptz DEFAULT now()-interval '1 hour', ADD expires_at timestamptz DEFAULT 'infinity';
    ALTER TABLE erp_private.dms_four_filing_actions ADD enrollment_id bigint,
      ADD batch_id uuid DEFAULT gen_random_uuid(), ADD completed_at timestamptz DEFAULT now();
    ALTER TABLE erp_private.ai_approval_plans ADD approve_run_id bigint DEFAULT 31;
    ALTER TABLE public.dms_document_events ADD id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
    INSERT INTO public.dms_document_events(document_id,event_type,performed_by,metadata_json)
      SELECT 11,'approve_save_db_transaction_completed',actor_id,
        jsonb_build_object('operation_id',operation_id,'approve_run_id',31,'file_id',11,'version_id',110)
      FROM erp_private.dms_four_filing_actions WHERE intake_id=11;
    CREATE TABLE public.dms_upload_sessions AS
      SELECT intake_id AS id,intake_id AS document_id,company_id AS owning_company_id,
        branch_id AS owning_branch_id,result_id AS ai_result_id,31 AS approve_run_id,
        original_hash AS sha256_hash,'completed'::text AS approve_status,100 AS file_size_bytes,
        NULL::timestamptz AS discarded_at,NULL::timestamptz AS deleted_at
      FROM erp_private.dms_four_filing_actions;
    CREATE FUNCTION erp_private.dms_standing_notice_grants(bigint,bigint,bigint,text)
      RETURNS boolean LANGUAGE sql AS $$ SELECT ($1,$2,$3,$4)=(2,1,1,'hr') $$;
    CREATE FUNCTION erp_private.ai_mod04_reviewer_eligible(bigint,bigint)
      RETURNS boolean LANGUAGE sql AS $$ SELECT ($1,$2)=(2,11) $$;
    CREATE FUNCTION erp_private.ai_mod04_lock_source(bigint)
      RETURNS void LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock($1) $$;
  `);
  await db.exec(sql('20261213081000','CREATE FUNCTION erp_private.dms_standing_notice_receipt',
    'CREATE OR REPLACE TRIGGER dms_br1_eid_filing_notice') +
    sql('20261213081000','CREATE TRIGGER dms_capture_standing_filing','-- Extend both existing'));

  // Failure to capture either event must roll back the entire filing statement.
  for (const mutation of [
    'UPDATE public.dms_upload_sessions SET owning_branch_id=2 WHERE id=11',
    'UPDATE erp_private.dms_standing_worker_policies SET revoked_at=now()',
    'UPDATE erp_private.dms_standing_worker_policies SET filing_notice_officer_id=1',
    `CREATE FUNCTION erp_private.qa_suppress_renewal_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_type='document_renewed' THEN RETURN NULL; END IF; RETURN NEW; END $$;
      CREATE TRIGGER qa_missing BEFORE INSERT ON public.dms_document_events
      FOR EACH ROW EXECUTE FUNCTION erp_private.qa_suppress_renewal_event()`,
  ]) {
    await db.exec('SAVEPOINT negative;' + mutation);
    await assert.rejects(db.exec(finish),err => err.code==='PT409' && /notification receipt/.test(err.message));
    await db.exec('ROLLBACK TO negative; RELEASE negative;');
    assert.deepEqual(await query(`SELECT status,is_archived FROM public.dms_documents WHERE id=10`),
      [{status:'active',is_archived:false}]);
    assert.deepEqual(await query(`SELECT 1 FROM erp_private.notification_events
      UNION ALL SELECT 1 FROM public.dms_renewal_requests WHERE document_id=10
      UNION ALL SELECT 1 FROM public.dms_expiry_reminders WHERE document_id=10 AND status='dismissed'`),[]);
  }

  await db.exec(finish);
  const replay = `SELECT erp_private.f07_commit_reviewed_renewal(r.id,10,100,11,110,
    r.new_expiry_date,NULL,p.payload->>'review_digest',false)->>'replayed' AS replayed
    FROM public.dms_renewal_requests r JOIN erp_private.f07_renewal_receipts p ON p.request_id=r.id
    WHERE r.document_id=10 AND r.status='renewed'`;
  assert.deepEqual(await query(replay),[{replayed:'true'}]);
  assert.deepEqual(await offsets(),[14,4,0]);
  assert.deepEqual(await query(`SELECT d.id::int AS doc_id,d.status,d.is_archived,v.id::int AS version
    FROM public.dms_documents d JOIN public.dms_document_versions v
    ON v.id=d.current_version_id AND v.document_id=d.id AND v.is_current
    WHERE d.id IN (10,11) ORDER BY d.id`),[
    {doc_id:10,status:'superseded',is_archived:true,version:100},
    {doc_id:11,status:'active',is_archived:false,version:110},
  ]);
  const notifications = `SELECT e.event_type,r.profile_id::int AS recipient,
    erp_private.dms_lock_standing_notice(e.id,r.profile_id,e.event_type) AS allowed,
    erp_private.dms_standing_notice_allowed(e.id,1,e.event_type) AS actor_allowed
    FROM erp_private.notification_events e JOIN erp_private.notification_event_recipients r ON r.event_id=e.id
    ORDER BY e.event_type`;
  const expected = ['dms_br1_renewal_committed','dms_numbered_filing_committed']
    .map(event_type => ({event_type,recipient:2,allowed:true,actor_allowed:false}));
  assert.deepEqual(await query(notifications),expected);
  await db.exec('UPDATE erp_private.dms_standing_worker_policies SET revoked_at=now()');
  assert.deepEqual(await query(notifications),expected.map(row => ({...row,allowed:false})));
  await db.exec('ROLLBACK');
  console.log('PASS F07 and F10 together, rollback on four capture failures, one intent per event on replay and revocation at delivery.');
};
