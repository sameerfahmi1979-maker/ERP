import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const outgoing = Object.freeze({
  intake: new Set(['intake', 'staging', 'ai', 'verification', 'duplicate', 'held']),
  staging: new Set(['staging', 'ai', 'verification', 'duplicate', 'held']),
  ai: new Set(['ai', 'verification', 'duplicate', 'held']),
  verification: new Set(['verification', 'filing', 'renewal', 'duplicate', 'held']),
  filing: new Set(['filing', 'renewal', 'completed', 'duplicate', 'held']),
  renewal: new Set(['renewal', 'completed', 'held']),
});
const activeStages = new Set(Object.keys(outgoing));
const sourceFields = ['itemId', 'version', 'etag', 'size', 'mime'];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const identifierPattern = /^[A-Za-z0-9_!-]{1,256}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const reasonPattern = /^[a-z][a-z0-9_-]{0,95}$/;
const typeCodePattern = /^[A-Z][A-Z0-9_-]{0,63}$/;
const nativeAuthorityHold = 'native_review_authority_unverified';
const policyHolds = new Set(['approval_policy_unreleased', nativeAuthorityHold]);
const receiptFields = Object.freeze({
  sha256: value => typeof value === 'string' && shaPattern.test(value),
  admissionOperationId: value => typeof value === 'string' && uuidPattern.test(value),
  sessionId: isPositiveInteger,
  sessionCode: value => typeof value === 'string' && /^[A-Fa-f0-9]{32}$/.test(value),
  aiResultId: isPositiveInteger,
  reviewedTypeId: isPositiveInteger,
  reviewedTypeCode: value => typeof value === 'string' && typeCodePattern.test(value),
  verificationPolicyDigest: value => typeof value === 'string' && shaPattern.test(value),
  approvalOperationId: value => typeof value === 'string' && uuidPattern.test(value),
  approvalReleaseDigest: value => typeof value === 'string' && shaPattern.test(value),
  approvalRunId: isPositiveInteger,
  documentId: isPositiveInteger,
  documentNo: value => typeof value === 'string' && /^[A-Za-z0-9_.\/-]{1,80}$/.test(value),
  fileId: isPositiveInteger,
  renewalRequestId: isPositiveInteger,
  renewalRevision: isPositiveInteger,
  submittedRenewalRevision: isPositiveInteger,
});

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isShortText(value, maximum) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function validateReason(reason, required = false) {
  if ((!required && reason === null) || (typeof reason === 'string' && reasonPattern.test(reason))) return;
  throw new Error('invalid_employee_lifecycle_reason');
}

function nextEvidence(current, patch) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'reason') {
      validateReason(value);
    } else {
      if (!Object.hasOwn(receiptFields, key) || !receiptFields[key](value)) {
        throw new Error('invalid_employee_lifecycle_evidence');
      }
      if (current[key] !== null && current[key] !== value) {
        throw new Error('employee_lifecycle_evidence_changed');
      }
    }
    next[key] = value;
  }
  if (next.admissionOperationId && !next.sha256) throw new Error('employee_lifecycle_source_hash_required');
  if (next.sessionCode && !next.sessionId) throw new Error('employee_lifecycle_session_id_required');
  if (next.aiResultId && !next.sessionId) throw new Error('employee_lifecycle_session_id_required');
  if (Boolean(next.reviewedTypeId) !== Boolean(next.reviewedTypeCode) ||
      (next.reviewedTypeId && !next.aiResultId)) {
    throw new Error('employee_lifecycle_reviewed_type_requires_result_and_reference');
  }
  if ((next.approvalReleaseDigest && !next.approvalOperationId) ||
      (Object.hasOwn(patch, 'approvalOperationId') && !next.approvalReleaseDigest)) {
    throw new Error('employee_lifecycle_approval_operation_and_release_required');
  }
  if (current.approvalOperationId && !current.approvalReleaseDigest && next.approvalReleaseDigest) {
    throw new Error('employee_lifecycle_retained_approval_release_unknown');
  }
  if (next.submittedRenewalRevision && (!next.renewalRequestId || !next.renewalRevision ||
      next.submittedRenewalRevision <= next.renewalRevision)) {
    throw new Error('employee_lifecycle_renewal_revision_unconfirmed');
  }
  return next;
}

function validateStage(caseData) {
  const { stage } = caseData;
  if (stage === 'held' || stage === 'duplicate') validateReason(caseData.reason, true);
  if (['staging', 'ai', 'verification', 'filing', 'renewal', 'completed'].includes(stage) &&
      (!caseData.sha256 || !caseData.admissionOperationId || !caseData.sessionId || !caseData.sessionCode)) {
    throw new Error('employee_lifecycle_admitted_source_required');
  }
  if (['verification', 'filing', 'renewal', 'completed'].includes(stage) && !caseData.aiResultId) {
    throw new Error('employee_lifecycle_ai_receipt_required');
  }
  if (stage === 'completed' && (!caseData.approvalOperationId || !caseData.approvalReleaseDigest || !caseData.documentId ||
      !caseData.documentNo || !caseData.fileId)) {
    throw new Error('employee_lifecycle_filing_receipt_required');
  }
}

export function openEmployeeLifecycleStore(file, { campaignId, folderId, companyId, expiresAt }) {
  const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt;
  if (typeof file !== 'string' || !isAbsolute(file) || /^[\\/]{2}/.test(file) ||
      typeof campaignId !== 'string' || !identifierPattern.test(campaignId) ||
      typeof folderId !== 'string' || !identifierPattern.test(folderId) ||
      !isPositiveInteger(companyId) || !isPositiveInteger(expiry)) {
    throw new Error('employee_lifecycle_persistent_scope_required');
  }
  const db = new DatabaseSync(file, { timeout: 3000 });

  function write(change) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function control() {
    const row = db.prepare('SELECT campaignId, folderId, companyId, expiresAt, paused, revision, reason, policyGeneration, policyDigest FROM lifecycle_control WHERE singleton = 1').get();
    return { ...row, paused: Boolean(row.paused) };
  }

  function getCase(itemId, version) {
    const row = db.prepare('SELECT * FROM lifecycle_cases WHERE itemId = ? AND version = ?').get(itemId, version);
    return row ? { ...row } : null;
  }

  function event(kind, now, caseData = null, reason = null, authorizationDigest = null) {
    db.prepare(`
      INSERT INTO lifecycle_events
        (kind, at, itemId, version, stage, leaseEpoch, sessionId, aiResultId, documentId, reason,
         reviewedTypeId, reviewedTypeCode, authorizationDigest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(kind, now, caseData?.itemId ?? null, caseData?.version ?? null, caseData?.stage ?? null,
      caseData?.leaseEpoch ?? null, caseData?.sessionId ?? null, caseData?.aiResultId ?? null,
      caseData?.documentId ?? null, reason, caseData?.reviewedTypeId ?? null, caseData?.reviewedTypeCode ?? null,
      authorizationDigest);
  }

  function currentLease(claim, now) {
    if (!isTime(now)) throw new Error('invalid_employee_lifecycle_time');
    if (!claim || !claim.leaseToken || !isPositiveInteger(claim.leaseEpoch)) return null;
    const row = db.prepare(`
      SELECT c.* FROM lifecycle_cases c JOIN lifecycle_control scope ON scope.singleton = 1
      WHERE c.itemId = ? AND c.version = ? AND c.stage = ? AND c.leaseToken = ? AND c.leaseEpoch = ?
        AND c.leaseUntil > ? AND scope.expiresAt > ? AND scope.paused = 0
    `).get(claim.itemId, claim.version, claim.stage, claim.leaseToken, claim.leaseEpoch, now, now);
    return row ? { ...row } : null;
  }

  function save(next) {
    const update = db.prepare(`
      UPDATE lifecycle_cases SET stage = $stage, reason = $reason, sha256 = $sha256,
        admissionOperationId = $admissionOperationId, sessionId = $sessionId, sessionCode = $sessionCode,
        aiResultId = $aiResultId, reviewedTypeId = $reviewedTypeId, reviewedTypeCode = $reviewedTypeCode,
        verificationPolicyDigest = $verificationPolicyDigest,
        approvalOperationId = $approvalOperationId, approvalReleaseDigest = $approvalReleaseDigest,
        approvalRunId = $approvalRunId,
        documentId = $documentId, documentNo = $documentNo, fileId = $fileId,
        renewalRequestId = $renewalRequestId, renewalRevision = $renewalRevision,
        submittedRenewalRevision = $submittedRenewalRevision,
        attempts = $attempts, nextAttemptAt = $nextAttemptAt, leaseToken = $leaseToken,
        leaseUntil = $leaseUntil, updatedAt = $updatedAt
      WHERE itemId = $itemId AND version = $version
    `);
    update.setAllowUnknownNamedParameters(true);
    update.run(next);
    return getCase(next.itemId, next.version);
  }

  try {
    write(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lifecycle_control (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          campaignId TEXT NOT NULL,
          folderId TEXT NOT NULL,
          companyId INTEGER NOT NULL,
          expiresAt INTEGER NOT NULL,
          paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
          revision INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          policyGeneration INTEGER,
          policyDigest TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS lifecycle_cases (
          itemId TEXT NOT NULL,
          version TEXT NOT NULL,
          etag TEXT NOT NULL,
          size INTEGER NOT NULL,
          mime TEXT NOT NULL,
          stage TEXT NOT NULL,
          reason TEXT,
          sha256 TEXT,
          admissionOperationId TEXT UNIQUE,
          sessionId INTEGER UNIQUE,
          sessionCode TEXT,
          aiResultId INTEGER,
          reviewedTypeId INTEGER,
          reviewedTypeCode TEXT,
          verificationPolicyDigest TEXT,
          approvalOperationId TEXT UNIQUE,
          approvalReleaseDigest TEXT,
          approvalRunId INTEGER,
          documentId INTEGER,
          documentNo TEXT,
          fileId INTEGER,
          renewalRequestId INTEGER,
          renewalRevision INTEGER,
          submittedRenewalRevision INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          nextAttemptAt INTEGER NOT NULL,
          leaseToken TEXT,
          leaseEpoch INTEGER NOT NULL DEFAULT 0,
          leaseUntil INTEGER,
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL,
          PRIMARY KEY (itemId, version)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS lifecycle_case_due
          ON lifecycle_cases (stage, nextAttemptAt, leaseUntil, createdAt);
        CREATE TABLE IF NOT EXISTS lifecycle_events (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL,
          at INTEGER NOT NULL,
          itemId TEXT,
          version TEXT,
          stage TEXT,
          leaseEpoch INTEGER,
          sessionId INTEGER,
          aiResultId INTEGER,
          documentId INTEGER,
          reason TEXT,
          reviewedTypeId INTEGER,
          reviewedTypeCode TEXT,
          authorizationDigest TEXT,
          FOREIGN KEY (itemId, version) REFERENCES lifecycle_cases (itemId, version)
        ) STRICT;
      `);
      const controlColumns = new Set(db.prepare('PRAGMA table_info(lifecycle_control)').all().map(row => row.name));
      if (!controlColumns.has('policyGeneration')) db.exec('ALTER TABLE lifecycle_control ADD COLUMN policyGeneration INTEGER');
      if (!controlColumns.has('policyDigest')) db.exec('ALTER TABLE lifecycle_control ADD COLUMN policyDigest TEXT');
      db.prepare(`
        INSERT INTO lifecycle_control (singleton, campaignId, folderId, companyId, expiresAt)
        VALUES (1, ?, ?, ?, ?) ON CONFLICT (singleton) DO NOTHING
      `).run(campaignId, folderId, companyId, expiry);
      const existing = control();
      if (existing.campaignId !== campaignId || existing.folderId !== folderId ||
          existing.companyId !== companyId || existing.expiresAt !== expiry) {
        throw new Error('employee_lifecycle_scope_mismatch');
      }
      const caseColumns = new Set(db.prepare('PRAGMA table_info(lifecycle_cases)').all().map(row => row.name));
      const eventColumns = new Set(db.prepare('PRAGMA table_info(lifecycle_events)').all().map(row => row.name));
      if (!caseColumns.has('reviewedTypeId')) db.exec('ALTER TABLE lifecycle_cases ADD COLUMN reviewedTypeId INTEGER');
      if (!caseColumns.has('reviewedTypeCode')) db.exec('ALTER TABLE lifecycle_cases ADD COLUMN reviewedTypeCode TEXT');
      if (!caseColumns.has('verificationPolicyDigest')) db.exec('ALTER TABLE lifecycle_cases ADD COLUMN verificationPolicyDigest TEXT');
      if (!caseColumns.has('approvalReleaseDigest')) db.exec('ALTER TABLE lifecycle_cases ADD COLUMN approvalReleaseDigest TEXT');
      if (!caseColumns.has('submittedRenewalRevision')) db.exec('ALTER TABLE lifecycle_cases ADD COLUMN submittedRenewalRevision INTEGER');
      if (!eventColumns.has('reviewedTypeId')) db.exec('ALTER TABLE lifecycle_events ADD COLUMN reviewedTypeId INTEGER');
      if (!eventColumns.has('reviewedTypeCode')) db.exec('ALTER TABLE lifecycle_events ADD COLUMN reviewedTypeCode TEXT');
      if (!eventColumns.has('authorizationDigest')) db.exec('ALTER TABLE lifecycle_events ADD COLUMN authorizationDigest TEXT');
    });
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    registerCase(input, { now = Date.now() } = {}) {
      const { itemId, version, etag, size, mime, stage = 'intake', reason = null } = input;
      if (typeof itemId !== 'string' || !identifierPattern.test(itemId) || !isShortText(version, 512) ||
          !isShortText(etag, 512) || !isTime(size) || !isShortText(mime, 127) ||
          !['intake', 'held', 'excluded'].includes(stage) || !isTime(now)) {
        throw new Error('invalid_employee_lifecycle_source');
      }
      validateReason(reason, stage !== 'intake');
      return write(() => {
        const existing = getCase(itemId, version);
        if (existing) {
          if (sourceFields.some(field => existing[field] !== input[field])) {
            throw new Error('employee_lifecycle_source_changed');
          }
          return existing;
        }
        const scope = control();
        if (scope.paused || scope.expiresAt <= now) return null;
        db.prepare(`
          INSERT INTO lifecycle_cases
            (itemId, version, etag, size, mime, stage, reason, nextAttemptAt, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(itemId, version, etag, size, mime, stage, reason, now, now, now);
        const row = getCase(itemId, version);
        event('registered', now, row, reason);
        return row;
      });
    },
    getCase,
    listCases() {
      return db.prepare('SELECT * FROM lifecycle_cases ORDER BY createdAt, itemId, version').all().map(row => ({ ...row }));
    },
    summarize() {
      const rows = db.prepare(`
        SELECT reviewedTypeId, reviewedTypeCode, stage, reason, COUNT(*) AS count
        FROM lifecycle_cases
        GROUP BY reviewedTypeId, reviewedTypeCode, stage, reason
        ORDER BY reviewedTypeCode, reviewedTypeId, stage, reason
      `).all();
      const summary = { total: 0, byStage: {}, byReason: {}, reviewedTypes: [],
        unknownType: { total: 0, byStage: {}, byReason: {} } };
      const types = new Map();
      const add = (target, row) => {
        target.total += row.count;
        target.byStage[row.stage] = (target.byStage[row.stage] ?? 0) + row.count;
        if (row.reason) {
          const previous = Object.hasOwn(target.byReason, row.reason) ? target.byReason[row.reason] : 0;
          target.byReason[row.reason] = previous + row.count;
        }
      };
      for (const row of rows) {
        add(summary, row);
        if (!row.reviewedTypeId || !row.reviewedTypeCode) {
          add(summary.unknownType, row);
          continue;
        }
        const key = `${row.reviewedTypeId}:${row.reviewedTypeCode}`;
        if (!types.has(key)) {
          const group = { reviewedTypeId: row.reviewedTypeId, reviewedTypeCode: row.reviewedTypeCode,
            total: 0, byStage: {}, byReason: {} };
          types.set(key, group);
          summary.reviewedTypes.push(group);
        }
        add(types.get(key), row);
      }
      return summary;
    },
    claim(stage, { limit = 1, leaseMs = 300_000, now = Date.now() } = {}) {
      if (!activeStages.has(stage) || !isPositiveInteger(limit) || limit > 16 ||
          !isPositiveInteger(leaseMs) || leaseMs > 900_000 || !isTime(now)) {
        throw new Error('invalid_employee_lifecycle_claim');
      }
      return write(() => {
        const scope = control();
        if (scope.paused || scope.expiresAt <= now) return [];
        const { count } = db.prepare('SELECT COUNT(*) AS count FROM lifecycle_cases WHERE stage = ? AND leaseUntil > ?').get(stage, now);
        const available = Math.max(0, limit - count);
        const candidates = db.prepare(`
          SELECT itemId, version FROM lifecycle_cases
          WHERE stage = ? AND nextAttemptAt <= ? AND (leaseUntil IS NULL OR leaseUntil <= ?)
          ORDER BY nextAttemptAt, createdAt, itemId, version LIMIT ?
        `).all(stage, now, now, available);
        const setLease = db.prepare(`
          UPDATE lifecycle_cases SET leaseToken = ?, leaseUntil = ?, leaseEpoch = leaseEpoch + 1,
            attempts = attempts + 1, updatedAt = ?
          WHERE itemId = ? AND version = ?
        `);
        return candidates.map(({ itemId, version }) => {
          setLease.run(randomUUID(), Math.min(now + leaseMs, scope.expiresAt), now, itemId, version);
          const claimed = getCase(itemId, version);
          event('claimed', now, claimed);
          return claimed;
        });
      });
    },
    isCurrent(claim, { now = Date.now() } = {}) {
      return Boolean(currentLease(claim, now));
    },
    patch(claim, fields, { now = Date.now() } = {}) {
      return write(() => {
        const current = currentLease(claim, now);
        if (!current) return null;
        const row = save({ ...nextEvidence(current, fields), updatedAt: now });
        event('evidence_retained', now, row, row.reason);
        return row;
      });
    },
    commit(claim, { stage, ...patch }, { now = Date.now() } = {}) {
      return write(() => {
        const current = currentLease(claim, now);
        if (!current) return null;
        if (!outgoing[current.stage].has(stage)) throw new Error('invalid_employee_lifecycle_transition');
        const next = { ...nextEvidence(current, patch), stage, nextAttemptAt: now, updatedAt: now,
          attempts: stage === current.stage ? current.attempts : 0, leaseToken: null, leaseUntil: null };
        validateStage(next);
        const row = save(next);
        event('committed', now, row, row.reason);
        return row;
      });
    },
    retry(claim, { reason, delayMs }, { now = Date.now() } = {}) {
      validateReason(reason, true);
      if (!isPositiveInteger(delayMs) || delayMs > 86_400_000) throw new Error('invalid_employee_lifecycle_retry');
      return write(() => {
        const current = currentLease(claim, now);
        if (!current) return null;
        const row = save({ ...current, reason, nextAttemptAt: now + delayMs, updatedAt: now,
          leaseToken: null, leaseUntil: null });
        event('retry_scheduled', now, row, reason);
        return row;
      });
    },
    bindPolicy(generation, digest, { now = Date.now() } = {}) {
      if (!isPositiveInteger(generation) || !shaPattern.test(digest)) throw Error('employee_lifecycle_policy_binding_invalid');
      return write(() => {
        const scope = control();
        if (scope.policyGeneration === generation && scope.policyDigest === digest) return scope;
        if (scope.expiresAt <= now || generation <= (scope.policyGeneration ?? 0) ||
            scope.policyDigest === digest) throw Error('employee_lifecycle_policy_generation_stale');
        db.prepare('UPDATE lifecycle_control SET policyGeneration = ?, policyDigest = ?, revision = revision + 1 WHERE singleton = 1')
          .run(generation, digest);
        db.prepare('UPDATE lifecycle_cases SET leaseToken = NULL, leaseUntil = NULL, updatedAt = ? WHERE leaseToken IS NOT NULL')
          .run(now);
        event('policy_bound', now, null, null, digest);
        return control();
      });
    },
    setPaused(paused, { reason, now = Date.now() } = {}) {
      if (typeof paused !== 'boolean' || !isTime(now)) throw new Error('invalid_employee_lifecycle_control');
      validateReason(reason, true);
      return write(() => {
        const scope = control();
        if (!paused && scope.expiresAt <= now) throw new Error('employee_lifecycle_campaign_expired');
        if (scope.paused === paused) return scope;
        db.prepare('UPDATE lifecycle_control SET paused = ?, revision = revision + 1, reason = ? WHERE singleton = 1')
          .run(Number(paused), reason);
        if (paused) {
          db.prepare(`
            UPDATE lifecycle_cases SET leaseToken = NULL, leaseUntil = NULL, updatedAt = ?
            WHERE leaseToken IS NOT NULL
          `).run(now);
        }
        event(paused ? 'paused' : 'resumed', now, null, reason);
        return control();
      });
    },
    requeueAdmission(itemId, version, { admission, policyDigest, now = Date.now() } = {}) {
      if (!admission || !isTime(now) || typeof policyDigest !== 'string' || !shaPattern.test(policyDigest)) return null;
      return write(() => {
        const scope = control();
        const current = getCase(itemId, version);
        if (scope.paused || scope.expiresAt <= now || scope.policyDigest !== policyDigest ||
            current?.stage !== 'held' || !['image_verified_subject_required', 'source_admission_not_released'].includes(current.reason) ||
            current.leaseToken || current.admissionOperationId || current.sessionId ||
            admission.itemId !== itemId || admission.version !== version ||
            (admission.mime ?? 'application/pdf') !== current.mime || !shaPattern.test(admission.sha256) ||
            (current.mime !== 'application/pdf' && admission.imagePurpose !== 'document_scan')) return null;
        const row = save({ ...current, stage: 'intake', reason: null, nextAttemptAt: now, updatedAt: now, attempts: 0 });
        event('admission_requeued', now, row, null, policyDigest);
        return row;
      });
    },
    requeueVerification(itemId, version, { reason, release, policyDigest, now = Date.now() } = {}) {
      validateReason(reason, true);
      if (!isTime(now)) throw new Error('invalid_employee_lifecycle_time');
      if (!release || typeof policyDigest !== 'string' || !shaPattern.test(policyDigest)) return null;
      return write(() => {
        const scope = control();
        if (scope.paused || scope.expiresAt <= now) return null;
        const current = getCase(itemId, version);
        if (current?.stage !== 'held' || !policyHolds.has(current.reason) ||
            !current.sessionId || !current.aiResultId || current.leaseToken ||
            current.approvalOperationId || current.documentId) return null;
        if (current.verificationPolicyDigest === policyDigest ||
            (current.reason === nativeAuthorityHold && !current.verificationPolicyDigest)) return null;
        // The caller verifies the signed policy. Reopen only its exact retained
        // case and record which accepted policy permitted this transition.
        if (release.campaignId !== scope.campaignId || release.companyId !== scope.companyId ||
            release.sourceItemId !== current.itemId || release.sourceVersion !== current.version ||
            release.sourceSha256 !== current.sha256 || release.sessionId !== current.sessionId ||
            release.aiResultId !== current.aiResultId || !isPositiveInteger(release.typeId) ||
            (current.reviewedTypeId && release.typeId !== current.reviewedTypeId) ||
            (current.reviewedTypeCode && release.typeCode !== current.reviewedTypeCode) ||
            !isShortText(release.policyRevision, 64)) return null;
        const used = db.prepare(`
          SELECT 1 FROM lifecycle_events
          WHERE kind = 'verification_requeued' AND itemId = ? AND version = ? AND authorizationDigest = ?
        `).get(itemId, version, policyDigest);
        if (used) return null;
        const next = { ...current, stage: 'verification', reason: null, nextAttemptAt: now,
          verificationPolicyDigest: policyDigest,
          updatedAt: now, attempts: 0 };
        validateStage(next);
        const row = save(next);
        event('verification_requeued', now, row, reason, policyDigest);
        return row;
      });
    },
    getControl: control,
    listEvents() {
      return db.prepare('SELECT * FROM lifecycle_events ORDER BY id').all().map(row => ({ ...row }));
    },
    close: () => db.close(),
  };
}
