const positiveId = value => Number.isSafeInteger(value) && value > 0;
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256Pattern = /^[0-9a-f]{64}$/;

export function employeeFilingReceipt(row, receipt) {
  if (!positiveId(row?.sessionId) || typeof row.approvalOperationId !== 'string' ||
      !operationIdPattern.test(row.approvalOperationId) || receipt?.completed !== true ||
      receipt.upload_session_id !== row.sessionId || receipt.operation_id !== row.approvalOperationId ||
      !positiveId(receipt.documentId) || typeof receipt.documentNo !== 'string' || !receipt.documentNo.trim() ||
      !positiveId(receipt.file_id) || !positiveId(receipt.approve_run_id)) return null;

  return {
    documentId: receipt.documentId,
    documentNo: receipt.documentNo,
    fileId: receipt.file_id,
    approvalRunId: receipt.approve_run_id,
  };
}

export function verifyEmployeeFilingReadback({ row, receipt, document, files, listing } = {}) {
  const approved = employeeFilingReceipt(row, receipt);
  if (!approved || approved.documentId !== row.documentId || approved.documentNo !== row.documentNo ||
      approved.fileId !== row.fileId || approved.approvalRunId !== row.approvalRunId ||
      typeof row.mime !== 'string' || !row.mime.trim() ||
      typeof row.sha256 !== 'string' || !sha256Pattern.test(row.sha256)) return false;

  if (document?.id !== row.documentId || document.number !== row.documentNo || document.status !== 'active' ||
      !positiveId(document.currentVersionId)) return false;

  if (!Array.isArray(files?.rows) || files.hasMore !== false) return false;
  const originals = files.rows.filter(file => file?.role === 'original');
  if (originals.length !== 1) return false;
  const [original] = originals;
  if (original.versionId !== document.currentVersionId || original.id !== row.fileId ||
      original.mime !== row.mime || original.sha256 !== row.sha256) return false;

  if (!Array.isArray(listing?.rows)) return false;
  const matches = listing.rows.filter(item => item?.id === row.documentId);
  return matches.length === 1 && matches[0].number === row.documentNo && matches[0].status === 'active';
}
