import { createHash } from 'node:crypto';
import { ConnectionError, matchesMachineDocument, maxDmsIntakeBytes, readLoopbackOrigin } from './connection.mjs';

const erpEndpoint = 'https://erp.algt.net/api/mobile/dms/v1';
const storageOrigin = 'https://mmiefuieduzdiiwnqpie.supabase.co';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const bearerFormat = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const sessionCode = /^[A-F0-9]{32}$/i;
const fingerprint = /^[a-f0-9]{64}$/;
const batchTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const maxBatchSize = 3;
const maxBytes = 3 * 1024 * 1024;
const intakeStatuses = new Set(['uploading', 'uploaded', 'ocr_processing', 'ai_processing',
  'review_pending', 'review_in_progress', 'failed', 'ocr_failed', 'ai_failed']);

function matchesUploadSignature(bytes, mime) {
  switch (mime) {
    case 'application/pdf':
      return /%PDF-\d\.\d/.test(bytes.subarray(0, 1024).toString('latin1')) &&
        bytes.subarray(-8192).includes('%%EOF');
    case 'image/jpeg':
      return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/png':
      return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    default:
      return false;
  }
}

// These optional legacy inputs narrow four-worker Intake. The release scope
// and the native lease remain separate mandatory checks. Do not fall back to
// an unrestricted transfer when a configured mode cannot be verified.
export function readDmsIntakePilotPolicy(env, graph, companyId, branchId) {
  const raw = env.DMS_FOUR_INTAKE_MAX_BYTES;
  const transport = env.DMS_FOUR_INTAKE_TRANSPORT;
  const checkpoint = env.DMS_FOUR_INTAKE_CHECKPOINT_DIR;
  const pins = [env.DMS_FOUR_INTAKE_PILOT_SOURCE_SHA256, env.DMS_FOUR_INTAKE_PILOT_OPERATION_SHA256,
    env.DMS_FOUR_INTAKE_PILOT_ORIGINAL_SHA256];
  const configured = pins.some(value => value !== undefined);
  if (!configured && raw === undefined && transport === undefined && checkpoint === undefined) return null;

  const limit = Number(raw);
  const invalid = () => new ConnectionError('dms_intake_pilot_configuration_invalid');
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(limit) ||
      limit < maxBytes || limit > 6 * 1024 * 1024 || checkpoint !== undefined) throw invalid();
  const expanded = limit > maxBytes;
  if (expanded ? transport !== 'scoped-signed' : transport !== undefined || configured) throw invalid();

  const hash = value => createHash('sha256').update(value).digest('hex');
  const ids = [graph?.tenantId, graph?.siteId, graph?.driveId, graph?.sourceId];
  const validId = id => Number.isSafeInteger(id) && id > 0;
  if (expanded && (!pins.every(pin => typeof pin === 'string' && fingerprint.test(pin) && !/^0+$/.test(pin)) ||
      !validId(companyId) || !(branchId === null || validId(branchId)) ||
      !ids.every(id => typeof id === 'string' && id.trim().length > 0))) throw invalid();
  if (expanded && (graph.scopedDelta === true ||
      (env.DMS_FOUR_WORKER_SCOPED_DELTA !== undefined && env.DMS_FOUR_WORKER_SCOPED_DELTA !== 'false') ||
      typeof graph.isRegisteredControlVersion !== 'function' ||
      graph.registeredControlVersions?.length !== 1)) {
    throw new ConnectionError('dms_intake_pilot_bound_exclusions_required');
  }
  const scope = expanded && [1, companyId, branchId, ...ids.map(hash)];
  function reason(file, operationId, originalHash) {
    if (!Number.isSafeInteger(file?.size) || file.size <= 0 || file.size > limit) return 'source_size_exceeded';
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.mime)) return 'source_file_unsupported';
    if (expanded && graph.isRegisteredControlVersion(file.id, file.version)) return 'source_registered_control';
    if (file.size <= maxBytes) return null;
    if (hash(JSON.stringify([...scope, file.id, file.version, file.etag, file.mime, file.size])) !== pins[0]) {
      return 'source_outside_scoped_intake_pilot';
    }
    if (operationId !== undefined && (typeof operationId !== 'string' || !uuid.test(operationId) ||
        hash(operationId) !== pins[1])) return 'operation_outside_scoped_intake_pilot';
    if (originalHash !== undefined && originalHash !== pins[2]) return 'original_outside_scoped_intake_pilot';
    return null;
  }
  // Call before the first download and on recovery. Only a verified, current
  // ERP response may supply proof. A local expected hash is never that proof.
  function proofReason(file, operationId, proof, reconcile = false) {
    const hold = reason(file, operationId);
    if (hold || file.size <= maxBytes) return hold;
    if (typeof operationId !== 'string' || proof?.storageOnlyOperation !== operationId ||
        proof.storageOnlyOriginalHash !== pins[2]) return 'native_storage_only_proof_required';
    if (proof.status === 'unconfirmed') return null;
    if (reconcile === true && proof.status === 'uploaded' && proof.originalHash === pins[2] &&
        proof.byteCount === file.size && proof.mime === file.mime && validId(proof.intakeId)) return null;
    return 'native_intake_outcome_unconfirmed';
  }
  return Object.freeze({ maxBytes: limit, observeControls: expanded,
    requiresProof: file => expanded && file.size > maxBytes, reason, proofReason });
}

export function readDmsPilotConfig(env) {
  if (!env.AGENT_DMS_PILOT) return null;
  const isBatch = env.AGENT_DMS_PILOT === 'small_batch';
  const continuous = env.AGENT_DMS_PILOT === 'continuous';
  if (!continuous && !isBatch && env.AGENT_DMS_PILOT !== 'one_file') throw new ConnectionError('invalid_pilot_mode');
  const agentCenterAdmission = env.PILOT_AGENT_CENTER_ADMISSION === '1';
  if (agentCenterAdmission && !continuous) throw new ConnectionError('agent_center_admission_requires_continuous');
  const agentCenterSharePointFlow = env.PILOT_AGENT_CENTER_SHAREPOINT_FLOW === '1';
  if (agentCenterSharePointFlow && !agentCenterAdmission) throw new ConnectionError('sharepoint_flow_requires_agent_center_admission');
  const config = {
    itemId: env.PILOT_GRAPH_ITEM_ID,
    etag: env.PILOT_GRAPH_ETAG,
    sha256: env.PILOT_FILE_SHA256,
    authUserId: env.PILOT_ERP_AUTH_USER_ID,
    operationId: env.PILOT_OPERATION_ID,
    companyId: Number(env.PILOT_ERP_COMPANY_ID),
    email: env.PILOT_ERP_EMAIL,
    password: env.PILOT_ERP_PASSWORD,
    oneFileSession: env.PILOT_ERP_ONE_FILE_SESSION,
    continuous,
    agentCenterAdmission,
    agentCenterSharePointFlow,
  };
  const employerCompanies = env.PILOT_EMPLOYER_COMPANY_IDS;
  if (employerCompanies) {
    const ids = employerCompanies.split(',').map(Number);
    if (!continuous || agentCenterAdmission || !/^[1-9]\d*(?:,[1-9]\d*)*$/.test(employerCompanies) ||
        ids.some(id => !Number.isSafeInteger(id) || id === config.companyId) || new Set(ids).size !== ids.length) {
      throw new ConnectionError('invalid_employer_routing_configuration');
    }
    config.employerCompanyIds = Object.freeze(ids);
  }
  if (agentCenterSharePointFlow) {
    const branch = env.PILOT_ERP_BRANCH_ID ?? '';
    const version = env.PILOT_GRAPH_VERSION;
    if (!/^[1-9]\d*$/.test(branch) || !Number.isSafeInteger(Number(branch)) ||
        !/^[A-Za-z0-9_!-]{1,256}$/.test(config.itemId ?? '') || !fingerprint.test(config.sha256 ?? '') ||
        typeof config.etag !== 'string' || !config.etag.trim() || config.etag.length > 512 || config.etag === '*' ||
        /[\u0000-\u001f\u007f]/u.test(config.etag) ||
        typeof version !== 'string' || version.length > 512 || !/^[ce]:[^\u0000-\u001f\u007f]+$/u.test(version)) {
      throw new ConnectionError('sharepoint_pilot_source_or_branch_unavailable');
    }
    config.branchId = Number(branch);
    config.sourceVersion = version;
  }
  if (!uuid.test(config.authUserId ?? '') ||
      !Number.isSafeInteger(config.companyId) || config.companyId <= 0 ||
      (config.oneFileSession
        ? !bearerFormat.test(config.oneFileSession) || Boolean(config.password)
        : !config.email || !config.password)) {
    throw new ConnectionError('pilot_configuration_incomplete');
  }
  if (continuous) {
    if (config.oneFileSession) throw new ConnectionError('continuous_requires_scoped_login');
  } else if (isBatch) {
    const from = env.PILOT_BATCH_FROM;
    const through = env.PILOT_BATCH_THROUGH;
    const offset = env.PILOT_BATCH_OFFSET ?? '0';
    const approvedHashes = (env.PILOT_BATCH_ALGT_SHA256 ?? '').split(',');
    if (!config.oneFileSession || !batchTimestamp.test(from ?? '') || !batchTimestamp.test(through ?? '') ||
        !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(through)) || from >= through ||
        (offset !== '0' && offset !== String(maxBatchSize)) ||
        approvedHashes.length > maxBatchSize || !approvedHashes.every(hash => fingerprint.test(hash)) ||
        new Set(approvedHashes).size !== approvedHashes.length) {
      throw new ConnectionError('pilot_batch_configuration_incomplete');
    }
    config.batch = Object.freeze({ from, through, offset: Number(offset), approvedHashes: Object.freeze(approvedHashes) });
  } else if (!/^[A-Za-z0-9_!-]{1,256}$/.test(config.itemId ?? '') ||
      typeof config.etag !== 'string' || !config.etag || config.etag.length > 512 ||
      !fingerprint.test(config.sha256 ?? '') || !uuid.test(config.operationId ?? '')) {
    throw new ConnectionError('pilot_configuration_incomplete');
  }
  return Object.freeze(config);
}

export function createDmsPilotClient(config, {
  fetch = globalThis.fetch, shutdown, erpOrigin, storageOrigin: boundStorageOrigin, allowCanonicalLiveOrigins = false,
  fourWorkerIntake = false, machineIntake = false,
} = {}) {
  // Bind the ceiling once. Neither the admission nor credentials can raise it.
  const uploadMaxBytes = fourWorkerIntake === true ? maxDmsIntakeBytes : maxBytes;
  let endpoint = erpEndpoint;
  let uploadOrigin = storageOrigin;
  if (erpOrigin !== undefined) {
    const trustedOrigin = allowCanonicalLiveOrigins ? new URL(erpEndpoint).origin : readLoopbackOrigin(erpOrigin);
    if (allowCanonicalLiveOrigins && (erpOrigin !== trustedOrigin ||
        (boundStorageOrigin !== undefined && boundStorageOrigin !== storageOrigin))) {
      throw new ConnectionError('pilot_origin_invalid');
    }
    endpoint = new URL('/api/mobile/dms/v1', trustedOrigin);
    uploadOrigin = boundStorageOrigin === undefined ? null
      : allowCanonicalLiveOrigins ? storageOrigin : readLoopbackOrigin(boundStorageOrigin);
  } else if (boundStorageOrigin !== undefined || allowCanonicalLiveOrigins) {
    throw new ConnectionError('pilot_origin_invalid');
  }
  const sharePointIntakeEndpoint = new URL('/api/internal/agents/sharepoint-intake', endpoint);
  let token = config.oneFileSession;
  let expiresAt = 0;
  let loginInFlight;
  const signal = ms => shutdown
    ? AbortSignal.any([shutdown, AbortSignal.timeout(ms)])
    : AbortSignal.timeout(ms);

  async function post(op, options = {}, timeout = 20_000, destination = endpoint) {
    let response;
    try {
      response = await fetch(destination, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ op, ...options }),
        redirect: 'error',
        signal: signal(timeout),
      });
    } catch {
      throw new ConnectionError(`pilot_${op}_unconfirmed`);
    }
    try {
      const result = await response.json();
      if (response.ok && result.success === true) return result.data;
    } catch {
      // ERP response bodies may include source details. Return a fixed reason.
    }
    throw new ConnectionError(`pilot_${op}_http_${response.status}`);
  }

  async function login() {
    token = undefined;
    const auth = await post('login', { email: config.email, password: config.password });
    if (auth?.userId !== config.authUserId || !bearerFormat.test(auth?.accessToken ?? '')) {
      throw new ConnectionError('pilot_actor_mismatch');
    }
    token = auth.accessToken;
    expiresAt = Number(auth.expiresAt) * 1000 || 0;
  }

  async function getAccessToken() {
    if (!token || (config.continuous && expiresAt < Date.now() + 240_000)) {
      loginInFlight ??= login().finally(() => { loginInFlight = undefined; });
      await loginInFlight;
    }
    return token;
  }

  return {
    getAccessToken,
    async profile() {
      await getAccessToken();
      return post('profile');
    },
    async scopes() {
      const scope = await post('scopes', { search: '', after: null });
      if (scope?.more || !Array.isArray(scope?.rows)) throw new ConnectionError('pilot_scope_unavailable');
      return scope.rows;
    },
    routeEmployer: (binding, bytes) => post('routeEmployer', {
      ...binding, pdfBase64: bytes.toString('base64'),
    }, 40_000, sharePointIntakeEndpoint),
    admit: request => post('admit', { request }),
    admitSharePoint: (request, sharePointLease) => post('admitSharePoint', { request, sharePointLease }),
    stageSharePoint: (binding, bytes) => post('stageSharePoint', { ...binding, pdfBase64: bytes.toString('base64') }, 60_000, sharePointIntakeEndpoint),
    async reviewSharePoint(binding) {
      const send = () => post('reviewSharePoint', binding, 180_000, sharePointIntakeEndpoint);
      try {
        return await send();
      } catch (error) {
        // An uncertain reply may already have committed. The original actor
        // and consumed lease can read that same receipt once more.
        if (shutdown?.aborted || !['pilot_reviewSharePoint_unconfirmed', 'pilot_reviewSharePoint_http_200'].includes(error?.message)) {
          throw error;
        }
        return send();
      }
    },
    async upload(admission, bytes, mime = 'application/pdf') {
      let target;
      try {
        if (!uploadOrigin) throw new ConnectionError('pilot_invalid_storage_destination');
        target = new URL(admission.uploadUrl, uploadOrigin);
      } catch {
        throw new ConnectionError('pilot_invalid_storage_destination');
      }
      if (target.origin !== uploadOrigin || target.username || target.password || target.hash ||
          !target.pathname.startsWith(`/storage/v1/object/upload/sign/dms-temp/sessions/${admission.code}/`) ||
          !target.searchParams.get('token')) {
        throw new ConnectionError('pilot_invalid_storage_destination');
      }
      if (fourWorkerIntake === true) {
        // The admission service signs one sanitized, bounded filename per session.
        const leaf = target.pathname.slice(`/storage/v1/object/upload/sign/dms-temp/sessions/${admission.code}/`.length);
        const grant = target.searchParams.get('token');
        if (!sessionCode.test(admission.code) || !/^[A-Za-z0-9._-]{1,200}$/.test(leaf) ||
            leaf === '.' || leaf === '..' || target.searchParams.size !== 1 || !grant?.trim() ||
            (allowCanonicalLiveOrigins && !bearerFormat.test(grant))) {
          throw new ConnectionError('pilot_invalid_storage_destination');
        }
      }

      if (!Buffer.isBuffer(bytes) || bytes.length > uploadMaxBytes ||
          !(matchesUploadSignature(bytes, mime) ||
            (fourWorkerIntake === true && machineIntake === true && matchesMachineDocument(bytes, mime)))) {
        throw new ConnectionError('pilot_invalid_upload_content');
      }
      let response;
      try {
        response = await fetch(target, {
          method: 'PUT', headers: { 'Content-Type': mime, 'x-upsert': 'false' },
          body: bytes, redirect: 'error', signal: signal(40_000),
        });
      } catch {
        throw new ConnectionError('pilot_transfer_unconfirmed');
      }
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new ConnectionError(`pilot_transfer_http_${response.status}`);
    },
    complete: (request, sessionId) => post('complete', { request, sessionId }),
    intake: code => post('intake', { code }),
    start: sessionId => post('start', { sessionId }, 180_000),
    filingTypes: () => post('types'),
    reviewAgentTick: scope => post('reviewAgentTick', scope, 360_000),
    filingFields: typeId => post('fields', { typeId }),
    verifyForFiling: context => post('verify', context, 60_000),
    fileExactIntake: request => post('approve', request, 120_000),
    closedApprovalReceipt: sessionId => post('recoverApproval', { sessionId, receiptOnly: true }),
    documentDetails: (documentId, employeeId) => post('documentDetails', {
      documentId, ...(employeeId === undefined ? {} : { employeeId }),
    }),
    originalFiles: (documentId, versionId) => post('documentSources', {
      documentId, versionId, kind: 'files', page: 1,
    }),
    documentsByNumber: number => post('documents', { search: number, page: 1 }),
    createReviewedRenewal: ({ op, ...request }) => post('documentRequestCreate', request),
    renewalCreationReceipt: original => post('documentReceiptLookup', { original }),
    submitRenewalReplacement: ({ op, ...request }) => post('documentRequestAct', request),
    scopedRenewals: parent => post('documentRequests', { audience: 'parent', parent, page: 1 }),
  };
}

export async function runDmsPilot({ config, client, graph, ledger, signal, source, sharePointLease }) {
  if (config.agentCenterAdmission && !uuid.test(sharePointLease ?? '')) {
    throw new ConnectionError('pilot_missing_admission_lease');
  }
  const canWrite = async () => !signal?.aborted && !(await ledger.read()).paused;
  if (!await canWrite()) return { status: 'paused' };
  const profile = await client.profile();
  if (profile?.userId !== config.authUserId || profile.capabilities?.upload !== true ||
      profile.capabilities?.preview !== true || profile.capabilities?.review !== true ||
      profile.capabilities?.numbering !== false) {
    throw new ConnectionError('pilot_actor_mismatch');
  }
  const scopes = await client.scopes();
  const branchId = config.agentCenterSharePointFlow ? config.branchId : null;
  const companyId = config.routedCompanyId ?? config.companyId;
  const allowedCompanies = [config.companyId, ...(config.employerCompanyIds ?? [])];
  const matchingScopes = scopes.filter(scope => scope.companyId === companyId && scope.branchId === branchId);
  // The protected path requires an explicitly scoped branch account. The older
  // company-wide pilot can still inherit branches within its own company.
  if (matchingScopes.length !== 1 || !allowedCompanies.includes(companyId) ||
      (config.employerCompanyIds?.length && !config.routedCompanyId) ||
      (config.agentCenterSharePointFlow && scopes.length !== 1) ||
      scopes.some(scope => (!config.oneFileSession && !allowedCompanies.includes(scope.companyId)) ||
        (scope.branchId !== null && (!Number.isSafeInteger(scope.branchId) || scope.branchId <= 0)))) {
    throw new ConnectionError('pilot_scope_mismatch');
  }
  if (config.agentCenterSharePointFlow && (!source || !uuid.test(config.operationId ?? ''))) {
    throw new ConnectionError('pilot_sharepoint_source_unconfirmed');
  }
  const { name, bytes } = source ?? await graph.readApprovedPdf(config.itemId, config.etag, signal);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes ||
      createHash('sha256').update(bytes).digest('hex') !== config.sha256) {
    throw new ConnectionError('pilot_fingerprint_mismatch');
  }
  if (typeof name !== 'string' || !/\.pdf$/i.test(name) || [...name].length > 500 ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(name)) throw new ConnectionError('pilot_filename_invalid');

  const request = {
    version: 1, operationId: config.operationId, authUserId: config.authUserId, context: null,
    scope: { companyId, branchId },
    metadata: { original_filename: name, mime_type: 'application/pdf', file_size_bytes: bytes.length, sha256_hash: config.sha256 },
  };
  if (!await canWrite()) return { status: 'paused' };
  if (config.agentCenterAdmission) {
    const receipt = await client.admitSharePoint(request, sharePointLease);
    if (!Number.isSafeInteger(receipt?.id) || receipt.id <= 0 || receipt.operationId !== request.operationId ||
        typeof receipt.replayed !== 'boolean') throw new ConnectionError('pilot_admission_unconfirmed');
    if (!config.agentCenterSharePointFlow) return { status: 'admission_retained', sessionId: receipt.id };
    const binding = { operationId: request.operationId, sessionId: receipt.id, sharePointLease };
    const matchesBinding = row => row?.operationId === binding.operationId && row.sessionId === binding.sessionId;
    if (!await canWrite()) return { status: 'paused' };
    const staged = await client.stageSharePoint(binding, bytes);
    if (!matchesBinding(staged) || staged.sha256 !== request.metadata.sha256_hash ||
        staged.byteCount !== bytes.length || !['staged', 'processing', 'review_pending'].includes(staged.state)) {
      throw new ConnectionError('pilot_sharepoint_stage_unconfirmed');
    }
    if (!await canWrite()) return { status: 'paused' };
    const review = await client.reviewSharePoint(binding);
    if (!matchesBinding(review) || review.state !== 'review_pending' ||
        ![review.resultId, review.reviewId, review.notificationEventId].every(id => Number.isSafeInteger(id) && id > 0)) {
      throw new ConnectionError('pilot_sharepoint_review_unconfirmed');
    }
    return { status: 'review_pending', sessionId: receipt.id };
  }
  const admission = await client.admit(request);
  if (admission?.duplicate === true) return { status: 'duplicate' };
  if (!Number.isSafeInteger(admission?.id) || admission.id <= 0 || !sessionCode.test(admission?.code ?? '')) {
    throw new ConnectionError('pilot_admission_unconfirmed');
  }
  const { id, code, uploadUrl } = admission;
  const read = async () => {
    const intake = await client.intake(code);
    if (intake?.id !== id || intake.code !== code || intake.documentId !== null || intake.duplicate ||
        !intakeStatuses.has(intake.status)) {
      throw new ConnectionError('pilot_intake_mismatch');
    }
    return intake.status;
  };
  if (uploadUrl) {
    if (!await canWrite()) return { status: 'paused' };
    await client.upload(admission, bytes);
    if (!await canWrite()) return { status: 'paused' };
    await client.complete(request, id);
  }
  let status = await read();
  if (status === 'uploaded') {
    if (!await canWrite()) return { status: 'paused' };
    try {
      await client.start(id);
    } catch (error) {
      status = await read();
      if (status === 'uploaded') throw error;
      return { status, sessionId: id, sessionCode: code };
    }
    status = await read();
  }
  return { status, sessionId: id, sessionCode: code };
}

export async function runDmsBatch({ config, client, graph, ledger, signal }) {
  const items = await ledger.batchCandidates(config.batch);
  if (items.length > maxBatchSize) throw new ConnectionError('pilot_batch_overflow');
  const approved = new Set(config.batch.approvedHashes);
  const processed = new Set();
  const receipts = [];
  for (const [index, item] of items.entries()) {
    const position = index + 1;
    if (signal?.aborted || (await ledger.read()).paused) {
      receipts.push({ position, status: 'paused' });
      break;
    }
    if (!item.current) {
      receipts.push({ position, status: 'held', reason: 'source_version_changed' });
      continue;
    }
    try {
      const source = await graph.readDiscoveredPdf(item.itemId, item.version, signal);
      const hash = createHash('sha256').update(source.bytes).digest('hex');
      if (!approved.has(hash)) {
        receipts.push({ position, status: 'held', reason: 'source_fingerprint_unapproved' });
        continue;
      }
      if (processed.has(hash)) {
        receipts.push({ position, status: 'duplicate' });
        continue;
      }
      processed.add(hash);
      // Reuse DMS admission for retries and future batches containing the same bytes.
      const id = createHash('sha256').update(JSON.stringify([
        'algt-sharepoint-dms-batch-v1', config.authUserId, config.companyId, hash,
      ])).digest().subarray(0, 16);
      id[6] = (id[6] & 0x0f) | 0x40;
      id[8] = (id[8] & 0x3f) | 0x80;
      const hex = id.toString('hex');
      const operationId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16),
        hex.slice(16, 20), hex.slice(20)].join('-');
      const receipt = await runDmsPilot({ config: { ...config, sha256: hash, operationId },
        client, graph, ledger, signal, source });
      receipts.push({ position, ...receipt });
      if (receipt.status === 'paused') break;
    } catch (error) {
      const reason = error instanceof ConnectionError ? error.message : 'pilot_batch_item_unconfirmed';
      receipts.push({ position, status: 'held', reason });
    }
  }
  return receipts;
}
