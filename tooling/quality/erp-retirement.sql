-- R1 retirement observation, PostgreSQL 17. One SELECT, no user rows or query text.
-- Run daily in a fresh read-only transaction on the same primary. Keep each
-- snapshot object in an external restricted ledger, separately per replacement.
-- The optional session input algt.retirement_monitor is JSON, for example
-- {"release_ref":"R1-example","owner_ref":"ops-team","verified_at":"2026-12-12T10:00:00Z","snapshots":[]}
-- Supply only an actual verified replacement time and its owner. Append the
-- returned snapshot objects unchanged to snapshots. No input gives a census.
-- After a broken window retain old evidence externally and start a new series.
-- Scans include audits. A NULL database reset time means no marker is known.
-- A reset of one relation followed by enough activity between samples may be
-- invisible. Check DBA reset/restore logs, external jobs, dynamic callers,
-- app/API dependencies, retention, rollback and separate disposal authority.
-- Rare processes require a full business cycle even if longer than 30 days.
WITH
input AS (
  SELECT coalesce(nullif(current_setting('algt.retirement_monitor', true), '')::jsonb, '{}'::jsonb) AS cfg
),
run AS (
  SELECT nullif(btrim(cfg->>'release_ref'), '') AS release_ref,
         nullif(btrim(cfg->>'owner_ref'), '') AS owner_ref,
         (cfg->>'verified_at')::timestamptz AS verified_at,
         statement_timestamp() AS observed_at,
         pg_postmaster_start_time() AS boot_at, db.stats_reset AS reset_at,
         current_setting('track_counts')::boolean AND NOT pg_is_in_recovery() AS usable,
         db.datid AS db_id
  FROM input CROSS JOIN pg_stat_database db WHERE db.datname = current_database()
),
targets(schemaname, relname, purpose) AS (
  VALUES
    ('public','tax_configurations','review_candidate'),
    ('public','fixed_charges','review_candidate'),
    ('public','maintenance_log','review_candidate'),
    ('public','billing_breakdown_items','review_candidate'),
    ('public','erp_dms_temp_cleanup_runs','external_job_check'),
    ('public','erp_dms_temp_cleanup_settings','external_job_check'),
    ('erp_private','dms_intake18_eid_comparison','preserve_evidence'),
    ('erp_private','dms_intake49_corrective_fill','preserve_evidence'),
    ('erp_private','dms_intake49_filing_enrollment_events','preserve_evidence'),
    ('erp_private','dms_intake49_filing_issuer_approvals','preserve_evidence'),
    ('erp_private','dms_intake49_preparation_observation','preserve_evidence'),
    ('erp_private','dms_legacy_job55_recovery','preserve_evidence')
),
inventory AS MATERIALIZED (
  SELECT relid, schemaname, relname, n_live_tup, seq_scan, coalesce(idx_scan,0) AS idx_scan,
         n_tup_ins, n_tup_upd, n_tup_del
  FROM pg_stat_user_tables WHERE schemaname IN ('public','erp_private','erp_comm_cost')
),
census AS (
  SELECT count(*) AS application_tables, count(*) FILTER (WHERE n_live_tup = 0) AS estimated_empty
  FROM inventory
),
observations AS MATERIALIZED (
  SELECT r.*, t.schemaname || '.' || t.relname AS relation_name,
         s.relid, pg_relation_filenode(s.relid) AS file_id,
         s.seq_scan, s.idx_scan, s.n_tup_ins, s.n_tup_upd, s.n_tup_del
  FROM targets t CROSS JOIN run r LEFT JOIN inventory s USING (schemaname, relname)
),
series AS (
  SELECT * FROM observations
  UNION ALL
  SELECT h.* FROM input
  CROSS JOIN LATERAL jsonb_to_recordset(cfg->'snapshots') AS h(
    release_ref text, owner_ref text, verified_at timestamptz, observed_at timestamptz,
    boot_at timestamptz, reset_at timestamptz, usable boolean, db_id oid,
    relation_name text, relid oid, file_id oid,
    seq_scan bigint, idx_scan bigint, n_tup_ins bigint, n_tup_upd bigint, n_tup_del bigint
  )
),
steps AS (
  SELECT s.*, lag(s.observed_at) OVER w AS previous_at,
         s.seq_scan - lag(s.seq_scan) OVER w AS sequential,
         s.idx_scan - lag(s.idx_scan) OVER w AS indexed,
         s.n_tup_ins - lag(s.n_tup_ins) OVER w AS inserted,
         s.n_tup_upd - lag(s.n_tup_upd) OVER w AS updated,
         s.n_tup_del - lag(s.n_tup_del) OVER w AS deleted
  FROM series s WINDOW w AS (PARTITION BY s.relation_name ORDER BY s.observed_at)
),
windows AS (
  SELECT s.relation_name, count(*) AS samples, min(s.observed_at) AS first_at,
         max(s.observed_at - previous_at) AS longest_gap,
         bool_or(s.usable IS NOT TRUE OR s.observed_at IS NULL OR coalesce(s.observed_at = previous_at,false)
                 OR s.observed_at < s.boot_at OR coalesce(s.observed_at < s.reset_at,false)
                 OR s.observed_at < o.verified_at OR s.observed_at > o.observed_at
                 OR s.release_ref IS DISTINCT FROM o.release_ref
                 OR s.owner_ref IS DISTINCT FROM o.owner_ref
                 OR s.verified_at IS DISTINCT FROM o.verified_at
                 OR num_nonnulls(s.seq_scan,s.idx_scan,s.n_tup_ins,s.n_tup_upd,s.n_tup_del) <> 5
                 OR least(s.seq_scan,s.idx_scan,s.n_tup_ins,s.n_tup_upd,s.n_tup_del) < 0) AS invalid,
         bool_or(s.db_id IS DISTINCT FROM o.db_id OR s.boot_at IS DISTINCT FROM o.boot_at
                 OR s.reset_at IS DISTINCT FROM o.reset_at OR s.relid IS DISTINCT FROM o.relid
                 OR s.file_id IS DISTINCT FROM o.file_id
                 OR coalesce(least(sequential,indexed,inserted,updated,deleted) < 0,false)) AS discontinuity,
         sum(sequential + indexed) AS scan_delta, sum(inserted + updated + deleted) AS write_delta
  FROM steps s JOIN observations o USING (relation_name) GROUP BY s.relation_name
),
checks AS (
  SELECT t.purpose, o.relation_name, i.n_live_tup AS estimated_rows,
         (SELECT count(*) FROM pg_constraint WHERE contype='f' AND confrelid=o.relid) AS inbound_fks,
         (SELECT count(*) FROM pg_constraint WHERE contype='f' AND conrelid=o.relid) AS outbound_fks,
         (SELECT count(DISTINCT rw.ev_class) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid=d.objid
          WHERE d.classid='pg_rewrite'::regclass AND d.refclassid='pg_class'::regclass
            AND d.refobjid=o.relid AND rw.ev_class<>o.relid) AS dependent_views,
         (SELECT count(*) FROM pg_trigger WHERE tgrelid=o.relid AND NOT tgisinternal) AS triggers,
         (SELECT count(*) FROM pg_policy WHERE polrelid=o.relid) AS policies,
         (SELECT count(*) FROM pg_proc WHERE position(t.relname IN prosrc)>0) AS routine_text_hits,
         w.samples, w.first_at,
         CASE WHEN o.verified_at IS NOT NULL AND o.release_ref IS NOT NULL AND o.owner_ref IS NOT NULL
                   AND NOT w.invalid AND NOT w.discontinuity AND coalesce(w.longest_gap,interval '0') <= interval '26 hours'
              THEN w.first_at + interval '720 hours' END AS earliest_review,
         w.longest_gap, w.discontinuity,
         CASE WHEN NOT w.invalid AND NOT w.discontinuity THEN w.scan_delta END AS scans,
         CASE WHEN NOT w.invalid AND NOT w.discontinuity THEN w.write_delta END AS writes,
         CASE
           WHEN o.relid IS NULL OR o.file_id IS NULL THEN 'missing_or_changed_relation'
           WHEN o.release_ref IS NULL OR o.owner_ref IS NULL OR o.verified_at IS NULL THEN 'baseline_only'
           WHEN w.discontinuity THEN 'restart_reset_or_replacement'
           WHEN w.invalid THEN 'invalid_evidence'
           WHEN w.longest_gap > interval '26 hours' THEN 'daily_sample_gap'
           WHEN o.observed_at - w.first_at < interval '720 hours' THEN 'observing'
           WHEN w.scan_delta > 0 OR w.write_delta > 0 THEN 'investigate_activity'
           ELSE 'quiet_window_review_only'
         END AS window_status, to_jsonb(o) AS snapshot
  FROM targets t LEFT JOIN inventory i USING (schemaname,relname)
  JOIN observations o ON o.relation_name = t.schemaname || '.' || t.relname
  JOIN windows w ON w.relation_name=o.relation_name
)
SELECT c.*, census.*, 'preserve' AS disposition
FROM checks c CROSS JOIN census ORDER BY c.relation_name;
