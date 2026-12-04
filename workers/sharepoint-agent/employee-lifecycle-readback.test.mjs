import assert from 'node:assert/strict';
import test from 'node:test';
import { employeeFilingReceipt, verifyEmployeeFilingReadback } from './employee-lifecycle-readback.mjs';

function evidence(mime = 'application/pdf') {
  const row = {
    sessionId: 17, approvalOperationId: '6885ab17-ff0b-4715-b5ab-b965b30971d3',
    documentId: 294, documentNo: 'DMS-2026-000294', fileId: 398, approvalRunId: 19,
    mime, sha256: 'af'.repeat(32),
  };
  const receipt = {
    completed: true, upload_session_id: row.sessionId, operation_id: row.approvalOperationId,
    documentId: row.documentId, documentNo: row.documentNo, file_id: row.fileId, approve_run_id: row.approvalRunId,
  };
  const document = { id: row.documentId, number: row.documentNo, status: 'active', currentVersionId: 22 };
  const original = { id: row.fileId, versionId: document.currentVersionId, role: 'original', mime, sha256: row.sha256 };
  const files = {
    rows: [original, { id: 399, versionId: document.currentVersionId, role: 'attachment' }],
    hasMore: false,
  };
  const listing = {
    rows: [{ id: 293, number: `${row.documentNo}-ALT`, status: 'active' }, {
      id: row.documentId, number: row.documentNo, status: 'active',
    }],
    total: 2,
    more: false,
  };
  return { row, receipt, document, files, listing };
}

test('completed approval binds the exact native session, operation and receipt identifiers', () => {
  const { row, receipt } = evidence();
  const { documentId, documentNo, fileId, approvalRunId } = row;
  assert.deepEqual(employeeFilingReceipt(row, receipt), { documentId, documentNo, fileId, approvalRunId });
  for (const patch of [
    { completed: false }, { upload_session_id: row.sessionId + 1 },
    { operation_id: '6885ab17-ff0b-4715-b5ab-b965b30971d4' },
    { documentId: 0 }, { documentNo: ' ' }, { file_id: '398' }, { approve_run_id: -1 },
  ]) {
    assert.equal(employeeFilingReceipt(row, { ...receipt, ...patch }), null, Object.keys(patch)[0]);
  }
  assert.equal(employeeFilingReceipt({}, {}), null);
});

test('an attached derivative and additional search matches permit positive exact readback', () => {
  const input = evidence();
  input.listing.more = true;
  input.listing.total = 27;
  assert.equal(verifyEmployeeFilingReadback(input), true);
  assert.equal(verifyEmployeeFilingReadback(evidence('image/jpeg')), true);
});

test('a receipt may not differ from the retained filing identifiers', () => {
  const { row, receipt, ...reads } = evidence();
  for (const patch of [
    { documentId: row.documentId + 1 }, { documentNo: `${row.documentNo}-ALT` },
    { file_id: row.fileId + 1 }, { approve_run_id: row.approvalRunId + 1 },
  ]) {
    assert.equal(verifyEmployeeFilingReadback({ row, receipt: { ...receipt, ...patch }, ...reads }), false);
  }
  assert.equal(verifyEmployeeFilingReadback({ row, ...reads }), false);
});

test('a disappeared, inactive, renumbered or changed current document cannot be proved', () => {
  const input = evidence();
  assert.equal(verifyEmployeeFilingReadback({ ...input, document: null }), false);
  for (const patch of [
    { id: input.row.documentId + 1 }, { status: 'superseded' }, { number: 'OTHER' },
    { currentVersionId: 0 }, { currentVersionId: input.document.currentVersionId + 1 },
  ]) {
    assert.equal(verifyEmployeeFilingReadback({ ...input, document: { ...input.document, ...patch } }), false);
  }
});

test('the exact current original requires one complete match on role, version, file ID, MIME and digest', () => {
  const input = evidence();
  const [original] = input.files.rows;
  for (const patch of [
    { role: 'attachment' }, { versionId: original.versionId - 1 }, { id: original.id + 1 },
    { mime: 'image/jpeg' }, { mime: undefined }, { sha256: 'ba'.repeat(32) },
  ]) {
    const files = { rows: [{ ...original, ...patch }], hasMore: false };
    assert.equal(verifyEmployeeFilingReadback({ ...input, files }), false, Object.keys(patch)[0]);
  }
  for (const files of [null, { ...input.files, hasMore: true }, { rows: [original] },
    { rows: [original, { ...original, id: original.id + 1 }], hasMore: false }]) {
    assert.equal(verifyEmployeeFilingReadback({ ...input, files }), false);
  }
});

test('All Documents must return a positive active match for the exact ID and number', () => {
  const input = evidence();
  const [other, exact] = input.listing.rows;
  for (const rows of [
    [], [other], [null], [{ ...exact, id: 0 }], [{ ...exact, id: other.id }],
    [{ ...exact, id: String(exact.id) }], [{ ...exact, number: exact.number.toLowerCase() }],
    [{ ...exact, status: 'archived' }], [exact, { ...exact, number: other.number }],
  ]) {
    assert.equal(verifyEmployeeFilingReadback({ ...input, listing: { rows } }), false);
  }
  assert.equal(verifyEmployeeFilingReadback({ ...input, listing: null }), false);
});
