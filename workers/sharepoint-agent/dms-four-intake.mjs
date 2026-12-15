import { createHash } from 'node:crypto';
import { readDmsIntakePilotPolicy } from './dms-pilot.mjs';
import { ConnectionError, createSharePointConnection, isMachineDocument, maxDmsIntakeAncestors, maxDmsIntakeBytes, readConnectionConfig } from './connection.mjs';

const itemId = /^[A-Za-z0-9_!-]{1,256}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionCode = /^[A-F0-9]{32}$/;
const sourceVersion = /^[ce]:[^\u0000-\u001f\u007f]{1,510}$/u;
const sha256 = /^[a-f0-9]{64}$/;
const validId = value => Number.isSafeInteger(value) && value > 0;
const validName = value => typeof value === 'string' && value.length > 0 && [...value].length <= 500 &&
  !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
const formats = new Map([
  ['application/pdf', /\.pdf$/i],
  ['image/jpeg', /\.jpe?g$/i],
  ['image/png', /\.png$/i],
]);
const maxPendingFolders = 5000;
const reconcileIntervalMs = 24 * 60 * 60 * 1000;
const incompleteRetryMs = 15 * 60 * 1000;

function supported(file, machineDocuments) {
  return validId(file.size) && file.size <= maxDmsIntakeBytes &&
    (formats.get(file.mime)?.test(file.name) || (machineDocuments && isMachineDocument(file.name, file.mime)));
}

function validMetadata(file, sourceId) {
  return typeof file?.id === 'string' && itemId.test(file.id) && file.id !== sourceId &&
    validName(file.name) && file.name.length <= 500 &&
    typeof file.version === 'string' && sourceVersion.test(file.version) && Buffer.byteLength(file.version) <= 512 &&
    typeof file.etag === 'string' && file.etag.trim() && file.etag !== '*' && Buffer.byteLength(file.etag) <= 512 &&
    typeof file.mime === 'string' && file.mime.trim() && Buffer.byteLength(file.mime) <= 255 &&
    !/[\u0000-\u001f\u007f]/u.test(file.etag + file.mime) && Number.isSafeInteger(file.size) && file.size >= 0;
}

function readDiscoveryFile(file, sourceId, machineDocuments) {
  if (!validMetadata(file, sourceId) || !Array.isArray(file.ancestors) ||
      file.ancestors.length > maxDmsIntakeAncestors || file.ancestors.at(-1) !== sourceId ||
      new Set(file.ancestors).size !== file.ancestors.length ||
      file.ancestors.some(id => typeof id !== 'string' || !itemId.test(id) || id === file.id)) {
    throw new ConnectionError('dms_intake_discovery_binding_invalid');
  }
  const { id, name, version, etag, mime, size, ancestors } = file;
  return { kind: supported(file, machineDocuments) ? 'file' : 'unsupported', id, name, version, etag, mime, size, ancestors };
}

// Classify metadata before the opening observer drops all names and tags.
// Resolve the real ancestor chain only after the terminal delta page.
export function isOpeningMachineCandidate(item, sourceId) {
  const tag = item.cTag || item.eTag;
  if (typeof tag !== 'string') return false;
  const version = (item.cTag ? 'c:' : 'e:') + tag;
  const file = { id: item.id, name: item.name, version, etag: item.eTag, mime: item.file?.mimeType, size: item.size };
  return Boolean(validMetadata(file, sourceId) && supported(file, true));
}

function readCheckpoint(checkpoint) {
  if (!['inventory', 'delta'].includes(checkpoint?.mode) || typeof checkpoint.deltaCursor !== 'string' ||
      !checkpoint.deltaCursor || checkpoint.deltaCursor.length > 32768 || !Array.isArray(checkpoint.folders) ||
      checkpoint.folders.length > maxPendingFolders || (checkpoint.mode === 'inventory') !== Boolean(checkpoint.folders.length) ||
      (checkpoint.fullInventory !== undefined && typeof checkpoint.fullInventory !== 'boolean') ||
      (checkpoint.fullInventoryIncomplete !== undefined && typeof checkpoint.fullInventoryIncomplete !== 'boolean') ||
      (checkpoint.fullInventory === true && checkpoint.mode !== 'inventory') ||
      (checkpoint.retryInventory !== undefined && (checkpoint.retryInventory !== true ||
        checkpoint.fullInventoryIncomplete !== true || checkpoint.fullInventory === true)) ||
      (checkpoint.lastReconciledAt !== undefined &&
        (!Number.isSafeInteger(checkpoint.lastReconciledAt) || checkpoint.lastReconciledAt < 0)) ||
      checkpoint.folders.some(folder => typeof folder?.id !== 'string' || !itemId.test(folder.id) ||
        (folder.restarted !== undefined && folder.restarted !== true) ||
        folder.cursor !== null && (typeof folder.cursor !== 'string' || !folder.cursor || folder.cursor.length > 8192)) ||
      new Set(checkpoint.folders.map(folder => folder.id)).size !== checkpoint.folders.length) {
    throw new ConnectionError('dms_intake_checkpoint_invalid');
  }
  return checkpoint;
}

// One-time cutover from a completed drive delta. Pin the reviewed source,
// checkpoint version, lastReconciledAt and SHA-256 of the exact opaque cursor.
// Never submit that cursor to Graph. A successful scan_commit advances the
// existing version and makes this pin inert for later folder checkpoints.
function readReanchor(raw, graph, binding) {
  if (raw === undefined) return null;
  const match = /^([a-f0-9]{64}):([1-9][0-9]{0,15}):([1-9][0-9]{0,14}):([a-f0-9]{64})$/.exec(raw);
  if (!match || graph.intakeScope !== 'hr_root' || !graph.scopedDelta ||
      match[1] !== binding?.intakeScopeSha256 || !validId(Number(match[2]))) {
    throw new ConnectionError('dms_intake_reanchor_invalid');
  }
  return { version: Number(match[2]), reconciled: Number(match[3]), digest: match[4], drive: graph.driveId };
}

function verifyLegacyCheckpoint(current, pin) {
  const cursor = current.deltaCursor;
  const prefix = 'https://graph.microsoft.com/v1.0/drives/' + pin.drive + '/root/delta?';
  if (current.mode !== 'delta' || current.fullInventory !== false || current.fullInventoryIncomplete !== false ||
      current.lastReconciledAt !== pin.reconciled || Object.keys(current).length !== 6 ||
      !cursor.startsWith(prefix) || /[#\u0000-\u0020]/.test(cursor) ||
      createHash('sha256').update(cursor, 'utf8').digest('hex') !== pin.digest) {
    throw new ConnectionError('dms_intake_reanchor_mismatch');
  }
  const params = new URLSearchParams(cursor.slice(prefix.length));
  const token = params.get('token');
  const keys = [...params.keys()];
  if (!token?.trim() || /^'?latest'?$/i.test(token.trim()) || new Set(keys).size !== keys.length ||
      keys.some(key => !['token', '$top', '$select'].includes(key))) {
    throw new ConnectionError('dms_intake_reanchor_mismatch');
  }
}

function nextCheckpoint(deltaCursor, folders, lastReconciledAt, fullInventory = false, fullInventoryIncomplete = false) {
  return readCheckpoint({ mode: folders.length ? 'inventory' : 'delta', deltaCursor, folders,
    lastReconciledAt, fullInventory, fullInventoryIncomplete });
}

function enqueueFolders(existing, ids) {
  const alreadyQueued = new Set(existing.map(folder => folder.id));
  const children = [...new Set(ids)].filter(id => !alreadyQueued.has(id));
  return [...children.map(id => ({ id, cursor: null })), ...existing];
}

export function createDmsFourIntakeAdapter({ graph, client, config, signal, now = Date.now }) {
  const { sourceId, authUserId, companyId, branchId, pilot } = config;
  const readSource = file => readDiscoveryFile(file, sourceId, config.machineIntake === true && config.scopedDelta === true);
  const reserved = new Set([config.indexId, config.catalogId].filter(Boolean));
  if (!itemId.test(sourceId ?? '') || !uuid.test(authUserId ?? '') || !validId(companyId) ||
      (branchId !== null && !validId(branchId))) throw new ConnectionError('dms_intake_configuration_invalid');

  function inReservedFolder(file) {
    return reserved.has(file.id) || file.ancestors.some(id => reserved.has(id));
  }

  function addDiscoveryFile(changes, record) {
    const file = readSource(record);
    if (graph.isRegisteredControlVersion?.(file.id, file.version)) return;
    if (pilot?.reason(file)) file.kind = 'unsupported';
    // Retire any earlier discovery after a move without publishing protected metadata.
    changes.push(inReservedFolder(file) ? { kind: 'unavailable', id: file.id, reason: 'source_location_unconfirmed' } : file);
  }

  // Only a finished full walk can publish a retained control observation. Never
  // infer removal from absence in a filtered listing or start an upload for it.
  async function closeInventory(checkpoint, changes, more, fence) {
    if (checkpoint.mode === 'delta' && graph.isRegisteredControlVersion) {
      if (typeof graph.readRegisteredControls !== 'function') throw new ConnectionError('dms_intake_control_metadata_required');
      await ensureCurrent(fence);
      const controls = await graph.readRegisteredControls(signal);
      await ensureCurrent(fence);
      for (const record of controls) {
        if (record?.kind === 'unavailable' && typeof record.id === 'string' && itemId.test(record.id) && record.id !== sourceId &&
            !reserved.has(record.id) && /^control_(unknown|removed|outside)_[a-f0-9]{64}$/.test(record.reason)) {
          if (record.reason.startsWith('control_unknown_')) {
            // A failed metadata read is not proof of removal. Suppress the
            // end-of-inventory sweep and let the incomplete-walk retry run.
            checkpoint = { ...checkpoint, fullInventoryIncomplete: true };
            continue;
          }
          changes = changes.filter(change => change.id !== record.id);
          changes.push({ kind: 'unavailable', id: record.id, reason: record.reason });
          continue;
        }
        const file = readSource(record);
        const pinned = graph.isRegisteredControlVersion(file.id, file.version);
        if (inReservedFolder(file) || (!pinned && (!sourceVersion.test(record.registeredVersion ?? '') ||
            !graph.isRegisteredControlVersion(file.id, record.registeredVersion)))) {
          throw new ConnectionError('dms_intake_control_metadata_invalid');
        }
        // A direct metadata check is newer than the last directory page.
        changes = changes.filter(change => change.id !== file.id);
        if (pinned) changes.push({ ...file, kind: 'unsupported' });
        else addDiscoveryFile(changes, file);
      }
    }
    return { checkpoint, changes, more };
  }

  async function ensureCurrent(fence) {
    if (signal?.aborted || typeof fence !== 'function' || await fence() !== true || signal?.aborted) {
      throw new ConnectionError('dms_intake_claim_unavailable');
    }
  }

  // The queue can offer an upload even after a scan fails. Keep it blocked
  // until this adapter sees a compatible checkpoint or obtains a fresh anchor.
  let checkpointRejected = false;

  async function scan({ checkpoint, checkpointVersion, fence, reconcile = false }) {
    let current = null;
    const pin = config.reanchor;
    const cutover = pin && checkpointVersion === pin.version;
    if (pin && (!validId(checkpointVersion) || checkpointVersion < pin.version || checkpoint == null)) {
      checkpointRejected = true;
      throw new ConnectionError('dms_intake_reanchor_mismatch');
    }
    if (cutover) {
      checkpointRejected = true;
      current = readCheckpoint(checkpoint);
      verifyLegacyCheckpoint(current, pin);
    } else if (checkpoint != null) {
      checkpointRejected = true;
      current = readCheckpoint(checkpoint);
      if (graph.isDeltaCursor?.(current.deltaCursor) !== true) throw new ConnectionError('delta_cursor_invalid');
      if (config.scopedDelta && current.folders.some(folder => folder.cursor !== null &&
          graph.isReconciliationCursor?.(folder.id, folder.cursor) !== true)) {
        throw new ConnectionError('reconciliation_children_page_invalid');
      }
      checkpointRejected = false;
    }
    await ensureCurrent(fence);
    await graph.verifySource(signal);

    function startInventory(cursor) {
      return nextCheckpoint(cursor, [{ id: sourceId, cursor: null }], current?.lastReconciledAt ?? 0, true);
    }

    async function anchorInventory() {
      await ensureCurrent(fence);
      const initial = await graph.readChangePage(null, signal, { includeAllFiles: true });
      if (initial.more !== false || initial.changes?.length !== 0 || graph.isDeltaCursor?.(initial.cursor) !== true) {
        throw new ConnectionError('dms_intake_delta_anchor_invalid');
      }
      return startInventory(initial.cursor);
    }

    if (current === null || cutover) {
      current = await anchorInventory();
      await ensureCurrent(fence);
      // During a cutover keep uploads blocked until we observe the new,
      // committed checkpoint on the next lease or continuation.
      checkpointRejected = Boolean(cutover);
      // Commit the opening change token before a potentially expensive first
      // listing. A lost reply can then resume the same generation after restart.
      if (config.scopedDelta) return { checkpoint: current, changes: [], more: true };
    }
    if (current.mode === 'delta') {
      const dailyDue = !current.lastReconciledAt || now() - current.lastReconciledAt >= reconcileIntervalMs;
      if (reconcile || current.retryInventory || (dailyDue && !current.fullInventoryIncomplete)) {
        current = startInventory(current.deltaCursor);
      }
    }

    if (current.mode === 'inventory') {
      const [folder, ...rest] = current.folders;
      function inventoryCheckpoint(pending, incomplete = false) {
        const finishedFullWalk = current.fullInventory && !pending.length;
        const next = nextCheckpoint(current.deltaCursor, pending,
          finishedFullWalk ? now() : current.lastReconciledAt ?? 0, Boolean(current.fullInventory && pending.length),
          Boolean(current.fullInventoryIncomplete || ((current.fullInventory || config.scopedDelta) && incomplete)));
        if (current.retryInventory) next.retryInventory = true;
        return next;
      }
      await ensureCurrent(fence);
      function finish(next, changes) {
        const more = next.mode === 'inventory' || !reconcile;
        return current.fullInventory ? closeInventory(next, changes, more, fence) : { checkpoint: next, changes, more };
      }
      if (reserved.has(folder.id)) {
        return finish(inventoryCheckpoint(rest, true), []);
      }
      let page;
      try {
        page = await graph.readReconciliationPage(sourceId, folder.id, folder.cursor, signal, { includeUnavailable: true });
      } catch (error) {
        if (folder.cursor !== null && !folder.restarted && error instanceof ConnectionError && error.message === 'reconciliation_children_http_410') {
          await ensureCurrent(fence);
          // Re-list this folder after its queued siblings. The original change-feed anchor
          // and the native item/version keys still cover moves and repeated discoveries.
          const restart = { id: folder.id, cursor: null };
          if (config.scopedDelta) restart.restarted = true;
          return { checkpoint: inventoryCheckpoint([...rest, restart]), changes: [], more: true };
        }
        if (config.scopedDelta && folder.id === sourceId && folder.restarted && folder.cursor !== null &&
            error instanceof ConnectionError && error.message === 'reconciliation_children_http_410') {
          // A repeatedly expiring root continuation must not starve live
          // deltas. Keep the original anchor and suppress the missing sweep.
          await ensureCurrent(fence);
          return finish(inventoryCheckpoint(rest, true), []);
        }
        if (folder.id === sourceId || !(error instanceof ConnectionError) || ![
          'reconciliation_folder_out_of_scope', 'reconciliation_folder_changed',
          'reconciliation_children_http_404', 'reconciliation_children_http_403',
          'delta_item_http_403', 'reconciliation_children_http_410',
        ].includes(error.message)) throw error;
        await ensureCurrent(fence);
        // A lost page token is not evidence that this subtree disappeared.
        // Leave existing sources intact and let a fresh generation retry it.
        if (error.message === 'reconciliation_children_http_410') return finish(inventoryCheckpoint(rest, true), []);
        return finish(inventoryCheckpoint(rest, true), [{ kind: 'unavailable', id: folder.id,
          reason: error.message.endsWith('_403') ? 'access_unconfirmed' : 'source_location_unconfirmed' }]);
      }
      if (!Array.isArray(page?.entries) || page.entries.length > 100 ||
          (page.next !== null && (typeof page.next !== 'string' || page.next === folder.cursor))) {
        throw new ConnectionError('dms_intake_inventory_page_invalid');
      }
      const changes = [];
      const children = [];
      for (const entry of page.entries) {
        if (reserved.has(entry.folder) || reserved.has(entry.file?.id) || reserved.has(entry.unavailable)) continue;
        if (entry.file) addDiscoveryFile(changes, entry.file);
        else if (itemId.test(entry.unavailable ?? '') && entry.unavailable !== folder.id && entry.unavailable !== sourceId) {
          changes.push({ kind: 'unavailable', id: entry.unavailable, reason: entry.reason });
        } else if (typeof entry.folder === 'string' && itemId.test(entry.folder) && entry.folder !== folder.id && entry.folder !== sourceId) {
          children.push(entry.folder);
        } else throw new ConnectionError('dms_intake_inventory_entry_invalid');
      }
      const pending = page.next === null ? rest : [{ ...folder, cursor: page.next }, ...rest];
      await ensureCurrent(fence);
      // Inaccessible, malformed or unclassified entries are not evidence
      // that the prior contents of this subtree disappeared.
      const next = inventoryCheckpoint(enqueueFolders(pending, children),
        changes.some(change => change.kind === 'unavailable'));
      if (current.fullInventory && next.mode === 'delta' && !next.fullInventoryIncomplete) {
        try {
          // A concurrent move can shift a children page past an unchanged sibling.
          // Only a quiet walk may mark an unobserved source version as missing.
          next.fullInventoryIncomplete = await graph.inventoryWindowUnchanged(current.deltaCursor, signal) !== true;
        } catch (error) {
          if (!(error instanceof ConnectionError) || error.message !== 'delta_page_http_410') throw error;
          next.fullInventoryIncomplete = true;
        }
        await ensureCurrent(fence);
      }
      return finish(next, changes);
    }

    await ensureCurrent(fence);
    let page;
    try {
      page = await graph.readChangePage(current.deltaCursor, signal, { includeAllFiles: true });
    } catch (error) {
      if (!(error instanceof ConnectionError) || error.message !== 'delta_page_http_410') throw error;
      const replacement = await anchorInventory();
      await ensureCurrent(fence);
      return { checkpoint: replacement, changes: [], more: true };
    }
    if (!Array.isArray(page?.changes) || page.changes.length > 512 || typeof page.more !== 'boolean' ||
        (config.scopedDelta && (graph.isDeltaCursor?.(page.cursor) !== true ||
          (page.more && page.cursor === current.deltaCursor)))) {
      throw new ConnectionError('dms_intake_delta_page_invalid');
    }
    const folders = [];
    const changes = [];
    for (const change of page.changes) {
      if (typeof change?.id !== 'string' || !itemId.test(change.id) || change.id === sourceId) throw new ConnectionError('dms_intake_delta_entry_invalid');
      if (reserved.has(change.id)) continue;
      if (change.kind === 'folder') folders.push(change.id);
      else if (change.kind === 'unavailable') changes.push({ kind: 'unavailable', id: change.id, ...(change.reason ? { reason: change.reason } : {}) });
      else if (change.kind === 'file') {
        // A new version may later revert to the excluded control. Retire its
        // predecessor immediately without publishing control metadata.
        if (config.machineIntake && graph.isRegisteredControlVersion?.(change.id, change.version)) {
          changes.push({ kind: 'unavailable', id: change.id, reason: 'source_registered_control' });
        } else addDiscoveryFile(changes, change);
      }
      else throw new ConnectionError('dms_intake_delta_entry_invalid');
    }
    await ensureCurrent(fence);
    // Graph may never repeat a change after a transient permission, metadata or
    // ancestry lookup failure. Persist the need to recheck it alongside the
    // advanced cursor. Confirmed removals and excluded controls need no retry.
    const incomplete = current.fullInventoryIncomplete === true || (config.scopedDelta === true &&
      changes.some(change => change.kind === 'unavailable' &&
        ['access_unconfirmed', 'source_location_unconfirmed', 'source_metadata_unconfirmed'].includes(change.reason)));
    // SQL uses the last walk's finish time and incomplete flag together. Open the
    // next generation only on an empty terminal page, never on a delta change.
    const due = incomplete && !page.more &&
      now() - (current.lastReconciledAt ?? 0) >= incompleteRetryMs;
    if (due && page.changes.length === 0) {
      return { checkpoint: startInventory(page.cursor), changes, more: true };
    }
    const next = nextCheckpoint(page.cursor, enqueueFolders([], folders), current.lastReconciledAt,
      false, incomplete);
    // A busy feed may never produce an empty terminal page. Commit its changes
    // under the old generation and drain moved folders before reopening the root.
    if (due && config.scopedDelta) next.retryInventory = true;
    return { checkpoint: next, changes, more: page.more || folders.length > 0 || next.retryInventory === true };
  }

  async function intake({ item, operationId, fence, beginEffect, reconcile, effectReceipt, recoverIntake,
    admitIntake, ackIntake, sourceAvailable = true,
  }) {
    if (checkpointRejected) throw new ConnectionError('delta_cursor_invalid');
    const file = readSource(item);
    const registered = graph.isRegisteredControlVersion?.(file.id, file.version) === true;
    if (inReservedFolder(file)) sourceAvailable = false;
    if (!uuid.test(operationId ?? '')) throw new ConnectionError('dms_intake_operation_invalid');
    const sourceUnavailable = { outcome: 'held', receipt: { reason: 'native_intake_source_unavailable' } };
    if (!sourceAvailable && !reconcile && !registered) return sourceUnavailable;
    // A retained signed-transfer profile can only restrict the normal Intake
    // policy. Require the ERP's independent grant before fetching an original.
    let proof;
    if (pilot && !registered) {
      const outside = pilot.reason(file, operationId);
      if (outside) return { outcome: 'held', receipt: { reason: outside } };
      if (pilot.requiresProof(file)) {
        await ensureCurrent(fence);
        proof = await recoverIntake?.();
        const hold = pilot.proofReason(file, operationId, proof, reconcile);
        if (hold) return { outcome: 'held', receipt: { reason: hold } };
      }
    }
    if (reconcile) {
      await ensureCurrent(fence);
      if (typeof recoverIntake !== 'function' || !sha256.test(effectReceipt?.originalHash ?? '') ||
          effectReceipt.byteCount !== file.size || effectReceipt.mime !== file.mime) {
        return sourceAvailable ? { outcome: 'reconcile', receipt: { reason: 'native_intake_outcome_unconfirmed' } } : sourceUnavailable;
      }
      const result = proof ?? await recoverIntake();
      if (result?.status === 'uploaded') {
        if (!validId(result.intakeId) || result.originalHash !== effectReceipt.originalHash ||
            result.byteCount !== effectReceipt.byteCount || result.mime !== effectReceipt.mime) {
          return sourceAvailable ? { outcome: 'reconcile', receipt: { reason: 'native_intake_receipt_mismatch' } } : sourceUnavailable;
        }
        await ensureCurrent(fence);
        if (registered) return { outcome: 'held', receipt: {
          reason: 'source_registered_control_original_retained', originalHash: result.originalHash,
          byteCount: result.byteCount, mime: result.mime,
        } };
        return { outcome: 'uploaded', intakeId: result.intakeId,
          receipt: { originalHash: result.originalHash, byteCount: result.byteCount, mime: result.mime } };
      }
      if (result?.status !== 'unconfirmed') throw new ConnectionError('dms_intake_recovery_response_invalid');
    }
    if (registered) {
      await ensureCurrent(fence);
      return { outcome: reconcile ? 'reconcile' : 'held',
        receipt: { reason: reconcile ? 'source_registered_control_effect_unconfirmed' : 'source_registered_control' } };
    }
    if (!sourceAvailable) return sourceUnavailable;
    if (file.kind !== 'file') return { outcome: 'held',
      receipt: { reason: file.size > maxDmsIntakeBytes ? 'source_size_exceeded' : 'source_file_unsupported' } };

    await ensureCurrent(fence);
    await graph.verifySource(signal);
    await ensureCurrent(fence);
    let readTarget = file;
    // An uncertain admission retains its original request, including the
    // filename. A rename may change the eTag or ancestors while preserving
    // the cTag. Re-resolve that exact version inside the registered tree,
    // then verify it again on both sides of the download and by byte hash.
    if (config.machineIntake && reconcile && file.version.startsWith('c:')) {
      const current = await graph.readReconciliationMetadata(sourceId, file.id, file.version, signal);
      await ensureCurrent(fence);
      if (!current) return { outcome: 'reconcile', receipt: { reason: 'reconciliation_file_unverified' } };
      readTarget = readSource(current);
      if (readTarget.id !== file.id || readTarget.version !== file.version || readTarget.mime !== file.mime ||
          readTarget.size !== file.size || readTarget.kind !== 'file' || inReservedFolder(readTarget)) {
        return { outcome: 'reconcile', receipt: { reason: 'native_intake_recovery_source_changed' } };
      }
    }
    let source;
    try {
      source = await graph.readReconciliationFile(readTarget, sourceId, signal);
    } catch (error) {
      if (!(error instanceof ConnectionError) || ![
        'reconciliation_file_unverified', 'reconciliation_file_changed', 'reconciliation_file_signature_invalid',
        'pilot_size_changed',
      ].includes(error.message)) throw error;
      // Both metadata checks can fail on a temporary Graph 403/404. A held
      // job would strand a pending upload even after the original is readable
      // again. Keep the existing effect and let the queue bound the retries.
      if (error.message === 'reconciliation_file_unverified' || error.message === 'reconciliation_file_changed') {
        await ensureCurrent(fence);
        return { outcome: reconcile ? 'reconcile' : 'retry', receipt: { reason: error.message } };
      }
      return { outcome: 'held', receipt: { reason: error.message } };
    }
    if (!Buffer.isBuffer(source?.bytes) || source.bytes.length !== file.size || source.name !== readTarget.name) {
      return { outcome: 'held', receipt: { reason: 'source_binding_changed' } };
    }
    const originalHash = createHash('sha256').update(source.bytes).digest('hex');
    const scopeHold = pilot?.reason(file, operationId, originalHash);
    if (scopeHold) return { outcome: 'held', receipt: { reason: scopeHold } };
    if (reconcile && originalHash !== effectReceipt.originalHash) {
      return { outcome: 'held', receipt: { reason: 'native_intake_recovery_source_changed' } };
    }

    await ensureCurrent(fence);
    const profile = await client.profile();
    if (profile?.userId !== authUserId || profile.capabilities?.upload !== true ||
        profile.capabilities?.preview !== true || profile.capabilities?.numbering !== false) {
      return { outcome: 'held', receipt: { reason: 'native_intake_actor_refused' } };
    }
    await ensureCurrent(fence);
    const scopes = await client.scopes();
    if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0]?.companyId !== companyId || scopes[0].branchId !== branchId) {
      return { outcome: 'held', receipt: { reason: 'native_intake_scope_refused' } };
    }
    const request = {
      version: 1, operationId, authUserId, context: null, scope: { companyId, branchId },
      metadata: { original_filename: file.name, mime_type: file.mime, file_size_bytes: file.size, sha256_hash: originalHash },
    };

    await ensureCurrent(fence);
    if (typeof admitIntake !== 'function' || typeof ackIntake !== 'function' || (!reconcile && typeof beginEffect !== 'function')) {
      throw new ConnectionError('dms_intake_effect_unavailable');
    }
    if (config.machineIntake) {
      // Profile, grant and scope checks can outlive a rename or a move into
      // an excluded folder. Recheck the downloaded version before reservation
      // or replay, preserving the original request on uncertain admissions.
      const current = await graph.readReconciliationMetadata(sourceId, file.id, file.version, signal);
      await ensureCurrent(fence);
      const latest = current && readSource(current);
      if (!latest || latest.kind !== 'file' || inReservedFolder(latest) ||
          latest.id !== readTarget.id || latest.version !== readTarget.version ||
          latest.etag !== readTarget.etag || latest.name !== readTarget.name ||
          latest.size !== readTarget.size || latest.mime !== readTarget.mime ||
          latest.ancestors.length !== readTarget.ancestors.length ||
          latest.ancestors.some((id, index) => id !== readTarget.ancestors[index])) {
        return { outcome: reconcile ? 'reconcile' : 'retry', receipt: { reason: 'reconciliation_file_changed' } };
      }
    }
    if (!reconcile) {
      const effect = { originalHash, byteCount: file.size, mime: file.mime };
      const decision = await beginEffect(effect);
      if (decision?.status === 'duplicate' || decision?.status === 'retry') {
        return { outcome: decision.status, receipt: { ...effect, reason: decision.reason } };
      }
      if (decision?.status !== 'authorized') throw new ConnectionError('dms_intake_effect_unavailable');
      // The claim can be superseded while the reservation is in flight.
      // Recovery must keep the same operation ID if dispatch stops here.
      await ensureCurrent(fence);
    }
    const receipt = await admitIntake(request);
    if (!validId(receipt?.id) || !sessionCode.test(receipt.code ?? '') ||
        typeof receipt.duplicate !== 'boolean' ||
        (receipt.uploadUrl !== null && (typeof receipt.uploadUrl !== 'string' || !receipt.uploadUrl))) {
      throw new ConnectionError('dms_intake_admission_unconfirmed');
    }
    if (receipt.uploadUrl !== null) {
      await ensureCurrent(fence);
      await client.upload(receipt, source.bytes, file.mime);
    }
    // The native acknowledgment binds this operation and session to the current
    // storage object, exact size and SHA-256. Retry preserves this operation ID.
    await ensureCurrent(fence);
    const acknowledgment = await ackIntake(request, receipt.id);
    if (acknowledgment?.status !== 'uploaded') throw new ConnectionError('dms_intake_acknowledgment_unconfirmed');
    await ensureCurrent(fence);
    const retained = await client.intake(receipt.code);
    if (retained?.id !== receipt.id || retained.code !== receipt.code || retained.canPreview !== true ||
        retained.companyId !== companyId || retained.branchId !== branchId || retained.entityType !== null ||
        retained.entityId !== null || retained.name !== file.name || retained.mime !== file.mime) {
      throw new ConnectionError('dms_intake_receipt_scope_or_source_mismatch');
    }
    if (retained.status !== 'uploaded' || retained.documentId !== null || retained.ai !== null || retained.duplicate !== false) {
      return { outcome: 'held', receipt: { reason: 'native_intake_already_progressed' } };
    }
    await ensureCurrent(fence);
    return {
      outcome: 'uploaded', intakeId: receipt.id,
      receipt: { originalHash, byteCount: file.size, mime: file.mime },
    };
  }

  return { scan, intake };
}

// The reviewed manifest is independent of the runtime folder settings. Never
// infer an HR binding from an accessible folder or a locally computed default.
function bindIntakeScope(env, graph, companyId, branchId) {
  if (graph.intakeScope !== 'hr_root') {
    return graph.intakeScope === 'pilot' ? watchIntakeScope(env) : null;
  }
  const raw = env.DMS_FOUR_WORKER_RELEASE_MANIFEST;
  const sourceKey = env.DMS_FOUR_INTAKE_SOURCE_KEY;
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new ConnectionError('dms_intake_scope_unverified');
  }
  const { sourceCommit, workerImage, intakeArtifactSha256, intakeScope, intakeScopeSha256 } = manifest ?? {};
  // Keep the exact key order checked by the worker release verifier. Reject
  // duplicate JSON members, mixed scopes, and a missing or malformed digest.
  if (raw !== JSON.stringify({ sourceCommit, workerImage, intakeArtifactSha256, intakeScope, intakeScopeSha256 }) ||
      typeof sourceCommit !== 'string' || !/^(?!0{40}$)[a-f0-9]{40}$/.test(sourceCommit) ||
      typeof workerImage !== 'string' || !/^[a-z0-9][a-z0-9./:_-]*@sha256:(?!0{64}$)[a-f0-9]{64}$/.test(workerImage) ||
      typeof intakeArtifactSha256 !== 'string' || !/^(?!0{64}$)[a-f0-9]{64}$/.test(intakeArtifactSha256) ||
      intakeScope !== 'hr_root' || typeof intakeScopeSha256 !== 'string' || !sha256.test(intakeScopeSha256) ||
      !validId(companyId) || !validId(branchId) || typeof sourceKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sourceKey)) {
    throw new ConnectionError('dms_intake_scope_unverified');
  }

  // UTF-8 JSON array, numeric company/branch, lower-case site, case-sensitive IDs.
  const canonical = JSON.stringify([intakeScope, companyId, branchId, sourceKey, graph.tenantId, graph.clientId,
    graph.siteId, graph.driveId, graph.sourceId, graph.indexId, graph.catalogId]);
  if (createHash('sha256').update(canonical, 'utf8').digest('hex') !== intakeScopeSha256) {
    throw new ConnectionError('dms_intake_scope_unverified');
  }

  return watchIntakeScope(env, intakeScopeSha256);
}

function watchIntakeScope(env, intakeScopeSha256) {
  // A running handler cannot be retargeted, even by switching every pin and
  // the manifest together. Recreate it under the newly reviewed release.
  const inputs = [
    'DMS_FOUR_WORKER_RELEASE_MANIFEST', 'DMS_FOUR_INTAKE_SCOPE', 'DMS_FOUR_INTAKE_SOURCE_KEY',
    'DMS_FOUR_WORKER_SOURCE_EXCLUSIONS', 'DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256',
    'DMS_FOUR_INTAKE_MAX_BYTES', 'DMS_FOUR_INTAKE_TRANSPORT', 'DMS_FOUR_INTAKE_CHECKPOINT_DIR',
    'DMS_FOUR_INTAKE_PILOT_SOURCE_SHA256', 'DMS_FOUR_INTAKE_PILOT_OPERATION_SHA256',
    'DMS_FOUR_INTAKE_PILOT_ORIGINAL_SHA256', 'DMS_FOUR_WORKER_SCOPED_DELTA', 'DMS_FOUR_INTAKE_REANCHOR',
    'DMS_HR_INVENTORY_ENABLED', 'DMS_FOUR_WORKER_GRAPH_ORIGIN', 'DMS_FOUR_WORKER_LIVE_ORIGINS',
    'AGENT_MODE', 'DMS_FOUR_WORKER_BUILD_REVISION', 'GRAPH_CLIENT_SECRET', 'DMS_FOUR_WORKER_AUTH',
    'DMS_FOUR_WORKER_COMPANY_ID', 'DMS_FOUR_WORKER_BRANCH_ID', 'GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID',
    'GRAPH_SITE_ID', 'GRAPH_DRIVE_ID', 'GRAPH_SOURCE_FOLDER_ID', 'GRAPH_HR_ROOT_FOLDER_ID',
    'GRAPH_INDEX_FOLDER_ID', 'GRAPH_CATALOG_FOLDER_ID', 'GRAPH_PILOT_FOLDER_ID',
  ].map(key => [key, env[key]]);
  let changed = false;
  function assertIntakeScope() {
    changed ||= inputs.some(([key, value]) => env[key] !== value);
    if (changed) throw new ConnectionError('dms_intake_scope_changed');
  }
  return Object.freeze({ ...(intakeScopeSha256 && { intakeScopeSha256 }), assertIntakeScope });
}

export function createDmsFourIntakeHandler({ env, signal, companyId, branchId, authUserId, client,
  allowCanonicalLiveOrigins = false,
}) {
  const graphConfig = readConnectionConfig(env, { intakeOnly: true });
  const binding = bindIntakeScope(env, graphConfig, companyId, branchId);
  const reanchor = readReanchor(env.DMS_FOUR_INTAKE_REANCHOR, graphConfig, binding);
  const pilot = readDmsIntakePilotPolicy(env, graphConfig, companyId, branchId);
  const graphOrigin = env.DMS_FOUR_WORKER_GRAPH_ORIGIN;
  if (allowCanonicalLiveOrigins ? graphOrigin && graphOrigin !== 'https://graph.microsoft.com' : !graphOrigin) {
    throw new ConnectionError('dms_intake_graph_origin_invalid');
  }
  const graph = createSharePointConnection(graphConfig, { fourWorkerIntake: true, loopbackOrigin: allowCanonicalLiveOrigins ? undefined : graphOrigin });
  const adapter = createDmsFourIntakeAdapter({ graph, client, signal,
    config: { sourceId: graphConfig.sourceId, indexId: graphConfig.indexId, catalogId: graphConfig.catalogId,
      companyId, branchId, authUserId, pilot, reanchor, scopedDelta: graphConfig.scopedDelta === true,
      machineIntake: graphConfig.machineIntake === true } });
  function guarded(action) {
    if (!binding || typeof action !== 'function') return action;
    return async (...args) => {
      binding.assertIntakeScope();
      const result = await action(...args);
      binding.assertIntakeScope();
      return result;
    };
  }
  const fence = assertCurrent => guarded(async () => {
    const current = await assertCurrent();
    return current === undefined || current === true;
  });
  return {
    ...(binding && { assertIntakeScope: binding.assertIntakeScope }),
    source: Object.freeze({ tenantId: graphConfig.tenantId, siteId: graphConfig.siteId,
      driveId: graphConfig.driveId, rootItemId: graphConfig.sourceId,
      ...(graphConfig.intakeScope && { intakeScope: graphConfig.intakeScope }),
      ...(binding?.intakeScopeSha256 && { intakeScopeSha256: binding.intakeScopeSha256 }) }),
    scan: guarded(({ job, assertCurrent }) => {
      // Legacy signed-transfer recovery may still use an old configuration.
      // It never authorizes walking the entire drive for an HR-root scan.
      if (graphConfig.intakeScope === 'hr_root' && !graphConfig.scopedDelta) {
        throw new ConnectionError('dms_intake_scoped_delta_required');
      }
      return adapter.scan({
        checkpoint: job.checkpoint, checkpointVersion: job.checkpointVersion,
        fence: fence(assertCurrent), reconcile: job.kind === 'reconcile',
      });
    }),
    intake: guarded(({ job, assertCurrent, beginEffect, recoverIntake, admitIntake, ackIntake }) => {
      if (job.companyId !== companyId || job.branchId !== branchId || job.stage !== 'intake' ||
          job.sourceItem?.version !== job.sourceVersion) throw new ConnectionError('dms_intake_job_scope_mismatch');
      const recoveryOnly = graphConfig.intakeScope === 'hr_root' && !graphConfig.scopedDelta &&
        !pilot?.requiresProof(job.sourceItem);
      if (recoveryOnly && job.reconcile !== true) {
        throw new ConnectionError('dms_intake_scoped_delta_required');
      }
      return adapter.intake({
        item: job.sourceItem, operationId: job.operationId, fence: fence(assertCurrent),
        beginEffect: guarded(beginEffect), reconcile: job.reconcile === true, sourceAvailable: !recoveryOnly && job.sourceAvailable !== false,
        effectReceipt: job.effectReceipt, recoverIntake: guarded(recoverIntake),
        admitIntake: guarded(admitIntake), ackIntake: guarded(ackIntake),
      });
    }),
  };
}
