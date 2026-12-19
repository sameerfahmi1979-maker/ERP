import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const microsoftGraphOrigin = 'https://graph.microsoft.com';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const itemId = /^[A-Za-z0-9_!-]{1,256}$/;
const supportedMime = new Set(['application/pdf', 'image/jpeg', 'image/png']);
const officeParts = new Map([
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', ['docx', 'word/document.xml']],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ['xlsx', 'xl/workbook.xml']],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', ['pptx', 'ppt/presentation.xml']],
]);

export function isMachineDocument(name, mime) {
  if (typeof name !== 'string') return false;
  if (mime === 'text/plain') return /\.(?:txt|md)$/i.test(name);
  if (mime === 'text/markdown') return /\.md$/i.test(name);
  const part = officeParts.get(mime);
  return Boolean(part && name.toLowerCase().endsWith('.' + part[0]));
}

// A bounded signature check before transfer. Never inflate or render Office
// content here. The isolated ERP parser still has to prove the full structure.
export function matchesMachineDocument(bytes, mime) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxDmsIntakeBytes) return false;
  if (mime === 'text/plain' || mime === 'text/markdown') {
    if (bytes.subarray(0, 1024).includes('%PDF-')) return false;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let start = 0;
    for (let page = 0; page < 1000; page++) {
      const stop = bytes.indexOf(12, start);
      let text;
      try { text = decoder.decode(bytes.subarray(start, stop < 0 ? bytes.length : stop)); }
      catch { return false; }
      if (!text.trim() || /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffd]/u.test(text)) return false;
      if (stop < 0) return true;
      start = stop + 1;
    }
    return false;
  }
  const part = officeParts.get(mime);
  if (!part || bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) return false;
  let end = bytes.length - 22;
  const minimum = Math.max(0, end - 65535);
  while (end >= minimum && (bytes.readUInt32LE(end) !== 0x06054b50 ||
      end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--;
  if (end < minimum || bytes.readUInt32LE(end + 4) !== 0) return false;
  const count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16);
  if (count < 2 || count > 10000 || count !== bytes.readUInt16LE(end + 8) ||
      offset + bytes.readUInt32LE(end + 12) !== end) return false;
  const names = new Set();
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50 ||
        (bytes.readUInt16LE(offset + 8) & 1) !== 0) return false;
    const start = offset + 46;
    const stop = start + bytes.readUInt16LE(offset + 28);
    offset = stop + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (offset > end) return false;
    const name = bytes.toString('utf8', start, stop);
    if (!name || names.has(name) || /(?:vbaProject\.bin|ActiveX|embeddings\/)/i.test(name)) return false;
    names.add(name);
  }
  return offset === end && names.has('[Content_Types].xml') && names.has(part[1]);
}
const maxApprovedBytes = 3 * 1024 * 1024;
export const maxDmsIntakeBytes = 50 * 1024 * 1024;
// Match the gateway's discovery schema only on the release-bound folder feed.
// Pilot and drive-wide readers keep their smaller out-of-scope search budget.
export const maxDmsIntakeAncestors = 300;
const imageSignatures = new Map([
  ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
  ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
]);

export class ConnectionError extends Error {}

const graphErrors = new Set([
  'entra_client_secret_expired', 'entra_client_secret_invalid',
  'source_exclusion_registry_required', 'source_exclusion_registry_invalid', 'loopback_origin_invalid',
  'dms_intake_scope_invalid', 'distinct_folders_required', 'graph_identity_mismatch', 'entra_token_invalid',
  'source_folder_mismatch', 'index_folder_mismatch', 'catalog_folder_mismatch',
  'delta_item_mismatch', 'delta_item_invalid', 'delta_page_invalid', 'delta_resync_invalid',
  'delta_cursor_invalid', 'delta_file_metadata_invalid', 'delta_ancestry_invalid',
  'reconciliation_child_out_of_scope', 'reconciliation_child_conflict', 'reconciliation_folder_changed',
  'reconciliation_children_page_invalid', 'reconciliation_children_invalid', 'reconciliation_folder_out_of_scope',
  'reconciliation_folder_excluded', 'reconciliation_file_metadata_invalid', 'reconciliation_delta_metadata_invalid',
  'reconciliation_item_limit_invalid', 'reconciliation_inventory_bound_or_repeated_item',
  'reconciliation_file_binding_invalid', 'reconciliation_file_unverified', 'reconciliation_file_changed',
  'reconciliation_file_signature_invalid', 'pilot_download_destination_invalid', 'pilot_download_unavailable',
  'pilot_size_changed', 'pilot_item_invalid', 'pilot_source_unverified', 'pilot_source_changed', 'pilot_source_version_invalid',
]);
const graphRequestError = /^(?:entra_token|(?:source|index|catalog)_metadata|delta_(?:cursor|item|page)|reconciliation_(?:child|children)|pilot_download)_(?:http_[1-5]\d{2}|invalid_json|unreachable)$/;

// Report a closed set of failure classes only. A provider message, object ID
// or opaque cursor must never become a worker log field.
export function safeGraphFailure(error) {
  if (!(error instanceof ConnectionError) || typeof error.message !== 'string') return undefined;
  if (graphErrors.has(error.message) || graphRequestError.test(error.message)) return error.message;
}

// Entra error descriptions contain tenant and application details. Only a
// single documented numeric code from the token endpoint may leave this read.
export async function entraCredentialFailure(response) {
  if (response.status !== 400 && response.status !== 401) return null;
  const limit = 16 * 1024;
  const length = response.headers?.get('content-length');
  if (!response.body || (length != null && (!/^\d+$/.test(length) || Number(length) > limit))) return null;
  let reader;
  try {
    reader = response.body.getReader();
    const bytes = Buffer.alloc(limit);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > limit - size) return null;
      bytes.set(value, size);
      size += value.byteLength;
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (!Array.isArray(data?.error_codes) || data.error_codes.length !== 1) return null;
    if (data.error_codes[0] === 7000222) return 'entra_client_secret_expired';
    if (data.error_codes[0] === 7000215) return 'entra_client_secret_invalid';
    return null;
  } catch {
    // A failed diagnostic read must not replace the original HTTP status.
    return null;
  } finally {
    reader?.releaseLock();
  }
}

function registeredControlMatcher(env, config) {
  const raw = env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS;
  const checksum = env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256;
  if (raw === undefined && checksum === undefined) {
    if (env.DMS_HR_INVENTORY_ENABLED === '1' || (config.scopedDelta && config.intakeScope === 'hr_root')) {
      throw new ConnectionError('source_exclusion_registry_required');
    }
    return null;
  }
  const invalid = () => new ConnectionError('source_exclusion_registry_invalid');
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 131072 || typeof checksum !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(checksum) || createHash('sha256').update(raw, 'utf8').digest('hex') !== checksum.toLowerCase()) throw invalid();
  let registry;
  try {
    registry = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw invalid();
  }
  const scope = registry?.scope;
  if (registry?.completeInventory !== true || registry.unconfirmedTestNameCount !== 0 ||
      typeof scope?.tenantId !== 'string' || scope.tenantId.toLowerCase() !== config.tenantId.toLowerCase() ||
      typeof scope.siteId !== 'string' || scope.siteId.toLowerCase() !== config.siteId ||
      scope.driveId !== config.driveId || scope.sourceId !== config.sourceId ||
      !Array.isArray(registry.reservedSubtrees) || !Array.isArray(registry.testItems)) throw invalid();
  const reserved = new Map([['_agentindex', config.indexId], ['_document_catalog', config.catalogId]].filter(([, id]) => id));
  for (const subtree of registry.reservedSubtrees) {
    if (!subtree || !reserved.has(subtree.role) || reserved.get(subtree.role) !== subtree.itemId) throw invalid();
    reserved.delete(subtree.role);
  }
  if (reserved.size) throw invalid();
  // The gateway accepts at most 1,000 changes, including the final 100-item listing.
  if (registry.testItems.length > 900) throw invalid();
  const registered = new Set();
  for (const item of registry.testItems) {
    if (typeof item?.itemId !== 'string' || !itemId.test(item.itemId) || [config.sourceId, config.indexId, config.catalogId].includes(item.itemId) ||
        typeof item.version !== 'string' || !/^[ce]:[^\u0000-\u001f\u007f]{1,510}$/u.test(item.version) ||
        !/^[1-9][0-9]{0,18}$/.test(String(item.caseId ?? ''))) throw invalid();
    const key = JSON.stringify([item.itemId, item.version]);
    if (registered.has(key)) throw invalid();
    registered.add(key);
  }
  return {
    matches: (id, version) => registered.has(JSON.stringify([id, version])),
    versions: Object.freeze(registry.testItems.map(({ itemId: id, version }) => Object.freeze({ id, version }))),
  };
}

export function readLoopbackOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConnectionError('loopback_origin_invalid');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ConnectionError('loopback_origin_invalid');
  }
  return url.origin;
}

function checkIntakeScope(config, required) {
  const { intakeScope, pinnedRootId, sourceId, indexId, catalogId } = config;
  if (!required && intakeScope === undefined && pinnedRootId === undefined && catalogId === undefined) return;
  if (!['pilot', 'hr_root'].includes(intakeScope) || !itemId.test(pinnedRootId ?? '') || pinnedRootId !== sourceId ||
      (intakeScope === 'pilot' && catalogId !== undefined) ||
      (intakeScope === 'hr_root' && (!itemId.test(indexId ?? '') || !itemId.test(catalogId ?? '') ||
        new Set([sourceId, indexId, catalogId]).size !== 3))) {
    throw new ConnectionError('dms_intake_scope_invalid');
  }
}

export function readConnectionConfig(env, { intakeOnly = false } = {}) {
  function id(name, pattern) {
    const value = env[name];
    if (typeof value !== 'string' || !pattern.test(value)) {
      throw new ConnectionError(`invalid_${name}`);
    }
    return value;
  }

  const config = {
    tenantId: id('GRAPH_TENANT_ID', uuid),
    clientId: id('GRAPH_CLIENT_ID', uuid),
    driveId: id('GRAPH_DRIVE_ID', itemId),
    sourceId: id('GRAPH_SOURCE_FOLDER_ID', itemId),
    indexId: env.GRAPH_INDEX_FOLDER_ID || !intakeOnly ? id('GRAPH_INDEX_FOLDER_ID', itemId) : null,
  };
  if (intakeOnly) {
    const parts = env.GRAPH_SITE_ID?.split(',') ?? [];
    if (parts.length !== 3 || !/^[a-z0-9.-]+$/i.test(parts[0]) || !parts.slice(1).every(part => uuid.test(part))) {
      throw new ConnectionError('invalid_GRAPH_SITE_ID');
    }
    config.siteId = parts.join(',').toLowerCase();
    const scope = env.DMS_FOUR_INTAKE_SCOPE;
    if (scope === 'hr_root') {
      if (env.GRAPH_PILOT_FOLDER_ID !== undefined) throw new ConnectionError('dms_intake_scope_invalid');
      config.intakeScope = scope;
      config.pinnedRootId = id('GRAPH_HR_ROOT_FOLDER_ID', itemId);
      config.indexId = id('GRAPH_INDEX_FOLDER_ID', itemId);
      config.catalogId = id('GRAPH_CATALOG_FOLDER_ID', itemId);
    } else if (scope === 'pilot') {
      if (env.GRAPH_HR_ROOT_FOLDER_ID !== undefined || env.GRAPH_CATALOG_FOLDER_ID !== undefined) {
        throw new ConnectionError('dms_intake_scope_invalid');
      }
      config.intakeScope = scope;
      config.pinnedRootId = id('GRAPH_PILOT_FOLDER_ID', itemId);
    } else if (scope !== undefined || env.GRAPH_PILOT_FOLDER_ID !== undefined ||
        env.GRAPH_HR_ROOT_FOLDER_ID !== undefined || env.GRAPH_CATALOG_FOLDER_ID !== undefined) {
      throw new ConnectionError('dms_intake_scope_invalid');
    }
    const scopedDelta = env.DMS_FOUR_WORKER_SCOPED_DELTA;
    if (scopedDelta !== undefined && scopedDelta !== 'false' && scopedDelta !== 'true') {
      throw new ConnectionError('invalid_DMS_FOUR_WORKER_SCOPED_DELTA');
    }
    if (scopedDelta === 'true') config.scopedDelta = true;
    if (env.DMS_FOUR_WORKER_AUTH === 'machine-v1') {
      if (!config.scopedDelta || config.intakeScope !== 'hr_root') throw new ConnectionError('dms_intake_scope_invalid');
      config.machineIntake = true;
    }
    checkIntakeScope(config, config.scopedDelta === true);
    const registry = registeredControlMatcher(env, config);
    if (registry) {
      config.isRegisteredControlVersion = registry.matches;
      config.registeredControlVersions = registry.versions;
    }
  }
  if (config.sourceId === config.indexId) throw new ConnectionError('distinct_folders_required');
  if (!env.GRAPH_CLIENT_SECRET?.trim()) throw new ConnectionError('missing_GRAPH_CLIENT_SECRET');
  return Object.freeze({ ...config, clientSecret: env.GRAPH_CLIENT_SECRET });
}

function graphSkipToken(url) {
  return url.searchParams.get('$skiptoken') || url.searchParams.get('$skipToken');
}

function isDeltaCursor(value, driveId, graphOrigin) {
  if (typeof value !== 'string' || value.length > 32768) return false;
  try {
    const url = new URL(value);
    if (url.origin !== graphOrigin || url.username || url.password || url.hash) return false;
    const [, version, drives, drive, root, action] = url.pathname.split('/');
    if (version !== 'v1.0' || drives !== 'drives' || decodeURIComponent(drive) !== driveId || root !== 'root') return false;
    if (!action || url.pathname.split('/').length !== 6) return false;
    if (/^delta\(token=.+\)$/.test(action)) return true;
    const token = url.searchParams.get('token') || graphSkipToken(url);
    return action === 'delta' && Boolean(token) && token !== 'latest';
  } catch {
    return false;
  }
}

// Keep returned URLs opaque, but bind every saved, intermediate and terminal
// token to the same folder. Never accept an anchor reset as a continuation.
function isFolderDeltaCursor(value, config, origin, terminal) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 32768 || value.includes('#')) return false;
  try {
    const url = new URL(value);
    if (url.origin !== origin || url.username || url.password || value.split('?', 1)[0] !== origin + url.pathname) return false;
    const parts = url.pathname.split('/');
    if (parts.length !== 7 || parts[1] !== 'v1.0' || parts[2] !== 'drives' || decodeURIComponent(parts[3]) !== config.driveId ||
        parts[4] !== 'items' || decodeURIComponent(parts[5]) !== config.sourceId) return false;
    const action = decodeURIComponent(parts[6]);
    const match = /^delta\(token=(?:'([^']+)'|([^'()]+))\)$/.exec(action);
    if (action !== 'delta' && !match) return false;
    let token = match?.[1] ?? match?.[2];
    const seen = new Set();
    for (const [name, content] of url.searchParams) {
      const key = name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      if (key === '$select' || key === '$top') continue;
      if (token !== undefined || !(key === 'token' || (terminal !== false && key === '$deltatoken') ||
          (terminal !== true && (key === '$skiptoken' || key === 'skiptoken')))) return false;
      token = content;
    }
    return Boolean(token?.trim()) && !/^'?latest'?$/i.test(token.trim());
  } catch {
    return false;
  }
}

// A deletion can lack a parent. Reject any supplied conflicting identity before
// treating the ID as a tombstone, including the GUID-only parent site form.
function assertScopedIdentity(item, config) {
  const parent = item?.parentReference;
  const ids = item?.sharepointIds;
  const [host, site, web] = config.siteId.split(',');
  const mismatch = (value, ...expected) => value != null &&
    (typeof value !== 'string' || !expected.includes(value.toLowerCase()));
  if ((parent?.driveId != null && parent.driveId !== config.driveId) || mismatch(parent?.siteId, config.siteId, site) ||
      mismatch(ids?.tenantId, config.tenantId.toLowerCase()) || mismatch(ids?.siteId, site) || mismatch(ids?.webId, web)) {
    throw new ConnectionError('delta_item_mismatch');
  }
  if (ids?.siteUrl != null) {
    const url = typeof ids.siteUrl === 'string' && URL.canParse(ids.siteUrl) && new URL(ids.siteUrl);
    if (!url || url.origin !== 'https://' + host || url.username || url.password) throw new ConnectionError('delta_item_mismatch');
  }
}

function folderMatchesSite(folder, expectedSite) {
  const reference = folder?.parentReference?.siteId?.toLowerCase();
  if (reference === expectedSite) return true;

  // SharePoint can return the collection GUID in the parent reference.
  // In that response, the item must corroborate the entire site identity.
  const [host, collectionId, webId] = expectedSite.split(',');
  const ids = folder?.sharepointIds;
  if (reference !== collectionId || ids?.siteId?.toLowerCase() !== collectionId ||
      ids.webId?.toLowerCase() !== webId || typeof ids.siteUrl !== 'string' || !URL.canParse(ids.siteUrl)) {
    return false;
  }
  return new URL(ids.siteUrl).origin === `https://${host}`;
}

export function createSharePointConnection(config, { fetch = globalThis.fetch, now = Date.now, loopbackOrigin, fourWorkerIntake = false } = {}) {
  const reconciliationLimit = fourWorkerIntake === true ? maxDmsIntakeBytes : maxApprovedBytes;
  const fixtureOrigin = loopbackOrigin === undefined ? null : readLoopbackOrigin(loopbackOrigin);
  const scopedDelta = config.scopedDelta === true;
  if (scopedDelta && (fourWorkerIntake !== true || !config.siteId)) throw new ConnectionError('dms_intake_scope_invalid');
  // Only a legacy loopback rehearsal may omit an explicit Intake scope.
  checkIntakeScope(config, scopedDelta || (fourWorkerIntake && !fixtureOrigin));
  const hrRoot = config.intakeScope === 'hr_root';
  const fullTree = scopedDelta && hrRoot;
  const acceptsOriginal = (name, mime) => supportedMime.has(mime) ||
    (fullTree && config.machineIntake === true && isMachineDocument(name, mime));
  const ancestryLimit = fullTree ? maxDmsIntakeAncestors : 32;
  if (scopedDelta && hrRoot && (typeof config.isRegisteredControlVersion !== 'function' ||
      !Array.isArray(config.registeredControlVersions))) throw new ConnectionError('source_exclusion_registry_required');
  const reserved = new Set([config.indexId, config.catalogId].filter(Boolean));
  const graphOrigin = fixtureOrigin ?? microsoftGraphOrigin;
  const downloadOrigin = fixtureOrigin ?? 'https://algtnet.sharepoint.com';
  let cachedToken;
  const tokenURL = `${fixtureOrigin ?? 'https://login.microsoftonline.com'}/${config.tenantId}/oauth2/v2.0/token`;
  const driveURL = `${graphOrigin}/v1.0/drives/${config.driveId}`;
  const deltaURL = scopedDelta ? `${driveURL}/items/${config.sourceId}/delta` : `${driveURL}/root/delta`;
  const validDeltaCursor = (cursor, terminal) => scopedDelta
    ? isFolderDeltaCursor(cursor, config, graphOrigin, terminal) : isDeltaCursor(cursor, config.driveId, graphOrigin);

  function httpError(stage, response, credentialReason) {
    const error = new ConnectionError(credentialReason ?? stage + '_http_' + response.status);
    const retry = response.headers?.get('retry-after');
    if (retry && (credentialReason || response.status === 429 || response.status === 503)) {
      const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now();
      if (Number.isFinite(delay) && delay > 0) error.retryAfterMs = Math.min(604_800_000, Math.ceil(delay));
    }
    if (credentialReason) error.retryAfterMs = Math.max(300_000, error.retryAfterMs ?? 0);
    return error;
  }

  async function request(stage, url, options) {
    let response;
    try {
      const deadline = AbortSignal.timeout(15_000);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      response = await fetch(url, { ...options, redirect: 'error', signal });
    } catch {
      throw new ConnectionError(`${stage}_unreachable`);
    }
    if (!response.ok) {
      if (response.status === 401) cachedToken = undefined;
      const credentialReason = stage === 'entra_token' && !fixtureOrigin && url === tokenURL &&
        !response.redirected && (!response.url || response.url === tokenURL) ? await entraCredentialFailure(response) : null;
      await response.body?.cancel().catch(() => {});
      throw httpError(stage, response, credentialReason);
    }
    try {
      return await response.json();
    } catch {
      throw new ConnectionError(`${stage}_invalid_json`);
    }
  }

  async function acquireToken(signal) {
    if (cachedToken && cachedToken.expiresAt > now()) return cachedToken.value;
    const startedAt = now();
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      scope: `${microsoftGraphOrigin}/.default`,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    });
    const result = await request('entra_token', tokenURL, { method: 'POST', body, signal });
    if (typeof result?.access_token !== 'string' || !result.access_token ||
        typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer' ||
        !Number.isFinite(result.expires_in) || result.expires_in <= 0) {
      throw new ConnectionError('entra_token_invalid');
    }
    if (config.machineIntake) {
      // This client-credential response came directly from the tenant endpoint.
      // Match the observation worker's narrow reader before any Graph request.
      let claims;
      try {
        claims = JSON.parse(Buffer.from(result.access_token.split('.')[1], 'base64url').toString('utf8'));
      } catch {
        throw new ConnectionError('graph_identity_mismatch');
      }
      if (claims?.tid !== config.tenantId || (claims.appid ?? claims.azp) !== config.clientId ||
          (claims.azp != null && claims.azp !== config.clientId) ||
          ![microsoftGraphOrigin, '00000003-0000-0000-c000-000000000000'].includes(claims.aud) ||
          !Array.isArray(claims.roles) || claims.roles.length !== 1 || claims.roles[0] !== 'Files.SelectedOperations.Selected' ||
          claims.scp != null || result.expires_in <= 60) throw new ConnectionError('graph_identity_mismatch');
    }
    cachedToken = { value: result.access_token, expiresAt: startedAt + (result.expires_in - 60) * 1000 };
    return cachedToken.value;
  }

  async function get(stage, url, signal) {
    const token = await acquireToken(signal);
    return request(stage, url, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal });
  }

  async function verifyFolder(stage, id, parent, signal) {
    const selection = 'id,name,folder,parentReference' + (config.siteId ? ',sharepointIds' : '') +
      (config.intakeScope ? ',remoteItem' : '');
    const folder = await get(`${stage}_metadata`, `${driveURL}/items/${id}?$select=${selection}`, signal);
    if (scopedDelta) assertScopedIdentity(folder, config);
    if (folder?.id !== id || !folder.folder || folder.parentReference?.driveId !== config.driveId ||
        (config.siteId && !folderMatchesSite(folder, config.siteId)) || (config.intakeScope && folder.remoteItem) ||
        (parent && (folder.parentReference.id !== parent || (!hrRoot && folder.name !== '_AgentIndex')))) {
      throw new ConnectionError(`${stage}_folder_mismatch`);
    }
  }

  async function verifySource(signal) {
    await verifyFolder('source', config.sourceId, null, signal);
    if (hrRoot) {
      await Promise.all([
        verifyFolder('index', config.indexId, config.sourceId, signal),
        verifyFolder('catalog', config.catalogId, config.sourceId, signal),
      ]);
    }
  }

  async function verifyFolders() {
    await verifySource();
    if (!hrRoot) await verifyFolder('index', config.indexId, config.sourceId);
  }

  async function readItem(id, signal, strictPermission = false, controlMetadata = false) {
    try {
      const selection = 'id,name,folder,file,remoteItem,parentReference,eTag,cTag,size' +
        (controlMetadata ? ',root,deleted' : '') + (scopedDelta ? ',package' : '') +
        (scopedDelta ? ',sharepointIds' : '');
      const item = await get('delta_item', `${driveURL}/items/${id}?$select=${selection}`, signal);
      if (item?.id !== id) throw new ConnectionError('delta_item_mismatch');
      if (scopedDelta) assertScopedIdentity(item, config);
      return item;
    } catch (error) {
      if (error instanceof ConnectionError && (error.message === 'delta_item_http_404' ||
          (!strictPermission && error.message === 'delta_item_http_403'))) return null;
      throw error;
    }
  }

  async function readDeltaPage(cursor, shutdown) {
    if (cursor !== null && !validDeltaCursor(cursor)) throw new ConnectionError('delta_cursor_invalid');
    const deadline = AbortSignal.timeout(fullTree ? 240_000 : 90_000);
    const signal = shutdown ? AbortSignal.any([deadline, shutdown]) : deadline;
    const initial = new URLSearchParams({ token: 'latest', $top: fullTree ? '12' : '50',
      $select: 'id,parentReference,deleted' + (scopedDelta ? ',folder,remoteItem,package,sharepointIds' : '') });
    const result = await get('delta_page', cursor ?? `${deltaURL}?${initial}`, signal);
    const next = result?.['@odata.nextLink'];
    const final = result?.['@odata.deltaLink'];
    const continuation = next ?? final;
    if (!Array.isArray(result?.value) || result.value.length > 512 ||
        (next != null && (final != null || continuation === cursor)) || !validDeltaCursor(continuation, next == null)) {
      throw new ConnectionError('delta_page_invalid');
    }
    let entries = result.value;
    if (scopedDelta) {
      for (const entry of entries) {
        assertScopedIdentity(entry, config);
        if (entry?.id === config.sourceId && (!entry.folder || typeof entry.folder !== 'object' ||
            Array.isArray(entry.folder) || entry.deleted || entry.remoteItem || entry.package || entry.file)) {
          throw new ConnectionError('delta_page_invalid');
        }
      }
      // Only a terminal latest anchor may echo the verified folder itself.
      // During the walk any change, even to the folder, keeps the window open.
      if (cursor === null && entries.length === 1 && entries[0]?.id === config.sourceId) entries = [];
    }
    if (cursor === null && (entries.length || next != null)) throw new ConnectionError('delta_page_invalid');
    return { entries, cursor: continuation, more: next != null, signal };
  }

  async function inventoryWindowUnchanged(cursor, shutdown) {
    if (cursor === null) throw new ConnectionError('delta_cursor_invalid');
    const saved = await readDeltaPage(cursor, shutdown);
    if (saved.more || saved.entries.length) return false;
    // A saved nextLink can finish an older enumeration. Query its terminal deltaLink
    // once more to cover changes through the end of this inventory walk.
    const current = await readDeltaPage(saved.cursor, shutdown);
    return !current.more && current.entries.length === 0;
  }

  async function readChangePage(cursor, shutdown, { includeAllFiles = false } = {}) {
    const page = await readDeltaPage(cursor, shutdown);
    const { signal } = page;
    // The delta feed may repeat an ID. Use its last occurrence on the page.
    const latest = new Map();
    for (const entry of page.entries) {
      if (typeof entry?.id !== 'string' || !itemId.test(entry.id)) throw new ConnectionError('delta_item_invalid');
      latest.set(entry.id, entry);
    }
    const changes = [];
    const parents = new Map();
    for (const [id, entry] of latest) {
      if (id === config.sourceId || reserved.has(id)) continue;
      let item;
      let ancestors;
      try {
        item = entry.deleted ? null : await readItem(id, signal, includeAllFiles);
        ancestors = item && !(includeAllFiles && (item.remoteItem || item.package || (item.file && item.folder)))
          ? await resolveAncestry(item, hrRoot ? new Map() : parents, signal, includeAllFiles, includeAllFiles) : null;
      } catch (error) {
        if (!includeAllFiles || !(error instanceof ConnectionError) || error.message !== 'delta_item_http_403') throw error;
        changes.push({ id, kind: 'unavailable', reason: 'access_unconfirmed' });
        continue;
      }
      if (!ancestors) {
        // SQL applies this only to already-known items and descendants.
        changes.push({ id, kind: 'unavailable', ...(includeAllFiles ? {
          reason: entry.deleted ? 'source_removed' : 'source_location_unconfirmed',
        } : {}) });
        continue;
      }
      if (includeAllFiles) {
        if (item.folder) changes.push({ id, kind: 'folder' });
        else if (item.file) changes.push(reconciliationChange(item, ancestors));
        else changes.push({ id, kind: 'unavailable', reason: 'source_metadata_unconfirmed' });
        continue;
      }
      if (!supportedMime.has(item.file?.mimeType)) continue;
      const tag = item.cTag || item.eTag;
      if (typeof tag !== 'string' || !tag || typeof item.name !== 'string' || !item.name ||
          !Number.isSafeInteger(item.size) || item.size < 0) throw new ConnectionError('delta_file_metadata_invalid');
      changes.push({ id, kind: 'file', name: item.name, version: `${item.cTag ? 'c' : 'e'}:${tag}`,
        mime: item.file.mimeType, size: item.size, ancestors });
    }
    return { cursor: page.cursor, more: page.more, changes };
  }

  async function resolveAncestry(item, parents, signal, rejectRemote = false, strictPermission = false, distinguishOutside = false) {
    if (reserved.has(item.id)) return null;
    const visited = new Set([item.id]);
    const ancestors = [];
    let current = item;
    while (current?.parentReference?.driveId === config.driveId && current.parentReference.id) {
      const parent = current.parentReference.id;
      if (reserved.has(parent)) return distinguishOutside ? false : null;
      // Unknown drive siblings must not wedge the DMS cursor. Keep cycle checks strict.
      if (strictPermission && ancestors.length >= ancestryLimit && !visited.has(parent)) return null;
      if (typeof parent !== 'string' || !itemId.test(parent) || visited.has(parent) || ancestors.length >= ancestryLimit) {
        throw new ConnectionError('delta_ancestry_invalid');
      }
      ancestors.push(parent);
      if (parent === config.sourceId) return ancestors;
      visited.add(parent);
      if (!parents.has(parent)) parents.set(parent, await readItem(parent, signal, strictPermission, distinguishOutside));
      current = parents.get(parent);
      if (!current?.folder || (rejectRemote && (current.remoteItem || current.package || current.file))) return null;
    }
    // A readable drive root proves an outside location. A missing parent does not.
    return distinguishOutside && current?.root && current.folder && current.parentReference?.driveId === config.driveId
      ? false : null;
  }

  const childFields = 'id,name,folder,file,remoteItem,package,deleted,parentReference,eTag,cTag,size' +
    (config.siteId ? ',sharepointIds' : '');

  function verifyChild(child, folderId, ancestors) {
    if (config.siteId) assertScopedIdentity(child, config);
    if (typeof child?.id !== 'string' || !itemId.test(child.id) || child.parentReference?.id !== folderId ||
        child.parentReference.driveId !== config.driveId || ancestors.includes(child.id)) {
      throw new ConnectionError('reconciliation_child_out_of_scope');
    }
  }

  // Validate every occurrence before grouping. Keep this state local to the
  // listing so retrying a persisted page cannot suppress a newer revision.
  function collectChild(groups, child, folderId, ancestors) {
    verifyChild(child, folderId, ancestors);
    if (reserved.has(child.id)) return;
    if (child.deleted || (child.file && child.folder)) throw new ConnectionError('reconciliation_child_conflict');
    const copies = groups.get(child.id);
    if (!copies) groups.set(child.id, [child]);
    else if (!isDeepStrictEqual(copies[0], child)) copies.push(child);
  }

  async function resolveChildren(groups, folderId, signal) {
    const children = [];
    for (const [id, copies] of groups) {
      // A folder's child count or tag may change while pages are in flight.
      // Only its verified ID, parent and name are used for traversal.
      if (copies.length === 1 || copies.every(child => child.folder && !child.remoteItem && !child.package &&
          child.name === copies[0].name)) {
        children.push(copies[0]);
        continue;
      }
      // Unlike delta, /children has no last-occurrence ordering. Contradictory
      // evidence for one revision is invalid. Resolve distinct tags by ID.
      const versions = new Map();
      const sizes = new Map();
      function checkRevision(item) {
        if (!item.file || item.folder || item.remoteItem || item.package || item.deleted) {
          throw new ConnectionError('reconciliation_child_conflict');
        }
        const file = reconciliationFile(item, []);
        if ((versions.has(file.etag) && !isDeepStrictEqual(versions.get(file.etag), file)) ||
            (sizes.has(file.version) && sizes.get(file.version) !== file.size)) {
          throw new ConnectionError('reconciliation_child_conflict');
        }
        versions.set(file.etag, file);
        sizes.set(file.version, file.size);
      }
      for (const copy of copies) checkRevision(copy);
      if (versions.size === 1) {
        children.push(copies[0]);
        continue;
      }
      // A failed per-file read must never look like a missing parent folder.
      const current = await get('reconciliation_child', `${driveURL}/items/${id}?$select=${childFields}`, signal);
      if (current?.id !== id) throw new ConnectionError('reconciliation_child_conflict');
      verifyChild(current, folderId, [folderId]);
      checkRevision(current);
      children.push(current);
    }
    return children;
  }

  async function verifyListingAncestry(ancestors, signal) {
    const current = await folderAncestry(ancestors[0], signal, true);
    if (current.length !== ancestors.length || current.some((id, i) => id !== ancestors[i])) {
      throw new ConnectionError('reconciliation_folder_changed');
    }
  }

  async function readChildren(ancestors, signal, pageBudget) {
    const [folderId] = ancestors;
    if (hrRoot) await verifyListingAncestry(ancestors, signal);
    const url = `${driveURL}/items/${folderId}/children`;
    const selection = new URLSearchParams({ $top: '100', $select: childFields });
    let next = `${url}?${selection}`;
    const seen = new Set();
    const groups = new Map();
    while (next) {
      const parsed = new URL(next);
      if (parsed.origin !== graphOrigin || parsed.pathname !== new URL(url).pathname ||
          parsed.username || parsed.password || parsed.hash || seen.has(next) || --pageBudget.remaining < 0) {
        throw new ConnectionError('reconciliation_children_page_invalid');
      }
      seen.add(next);
      const page = await get('reconciliation_children', next, signal);
      if (!Array.isArray(page?.value) || page.value.length > 512) throw new ConnectionError('reconciliation_children_invalid');
      for (const child of page.value) {
        if (typeof child?.name !== 'string' || !child.name) {
          throw new ConnectionError('reconciliation_child_out_of_scope');
        }
        collectChild(groups, child, folderId, ancestors);
      }
      next = page['@odata.nextLink'] ?? null;
    }
    const children = await resolveChildren(groups, folderId, signal);
    if (hrRoot) await verifyListingAncestry(ancestors, signal);
    return children.filter(child => !child.remoteItem && !child.package);
  }

  async function folderAncestry(folderId, signal, exact = false) {
    if (!itemId.test(folderId ?? '') || reserved.has(folderId)) throw new ConnectionError('reconciliation_folder_out_of_scope');
    const folder = await readItem(folderId, signal, exact);
    const ancestors = folder?.folder && !(exact && (folder.remoteItem || folder.package || folder.file)) &&
      (folderId === config.sourceId ? [] : await resolveAncestry(folder, new Map(), signal, exact, exact));
    if (!ancestors) throw new ConnectionError('reconciliation_folder_out_of_scope');
    return [folderId, ...ancestors];
  }

  function reconciliationFile(item, ancestors) {
    const tag = item.cTag || item.eTag;
    if (typeof item.name !== 'string' || !item.name || typeof item.file.mimeType !== 'string' ||
        typeof tag !== 'string' || !tag || typeof item.eTag !== 'string' || !item.eTag ||
        !Number.isSafeInteger(item.size) || item.size < 0) {
      throw new ConnectionError('reconciliation_file_metadata_invalid');
    }
    return { id: item.id, name: item.name, version: `${item.cTag ? 'c' : 'e'}:${tag}`,
      etag: item.eTag, mime: item.file.mimeType, size: item.size, ancestors };
  }

  function reconciliationChange(item, ancestors) {
    try {
      const change = { kind: 'file', ...reconciliationFile(item, ancestors) };
      // One malformed file must not poison a whole page or advance a sweep
      // as if it were absent. PostgreSQL stores spaces after JSON separators.
      if (change.name.length > 500 || /[\u0000-\u001f\u007f-\u009f]/u.test(change.name) ||
          !change.mime.trim() || Buffer.byteLength(change.mime) > 255 || /[\u0000-\u001f\u007f]/u.test(change.mime) ||
          Buffer.byteLength(change.version) > 512 || !change.etag.trim() || change.etag === '*' || Buffer.byteLength(change.etag) > 512 ||
          /[\u0000-\u001f\u007f]/u.test(change.version + change.etag) ||
          Buffer.byteLength(JSON.stringify(change)) + ancestors.length + 24 > 16_384) {
        return { id: item.id, kind: 'unavailable', reason: 'source_metadata_unconfirmed' };
      }
      return change;
    } catch (error) {
      if (!(error instanceof ConnectionError) || error.message !== 'reconciliation_file_metadata_invalid') throw error;
      return { id: item.id, kind: 'unavailable', reason: 'source_metadata_unconfirmed' };
    }
  }

  // A deliberately filtered directory listing carries no negative evidence about
  // a registered item. Confirm its current version and ancestry using metadata.
  async function readRegisteredControls(shutdown) {
    const deadline = AbortSignal.timeout(60_000);
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
    const checks = [];
    const checked = new Set();
    for (const { id, version } of config.registeredControlVersions ?? []) {
      if (checked.has(id)) continue;
      checked.add(id);
      let current;
      let disposition = 'unknown';
      try {
        const item = await readItem(id, signal, true, true);
        if (item?.deleted) disposition = 'removed';
        else if (item?.file && !item.folder && !item.remoteItem && !item.package) {
          const ancestors = await resolveAncestry(item, new Map(), signal, true, true, true);
          if (ancestors === false) disposition = 'outside';
          else if (ancestors?.at(-1) === config.sourceId) current = reconciliationChange(item, ancestors);
        }
      } catch (error) {
        if (!(error instanceof ConnectionError) || error.message !== 'delta_item_http_403') throw error;
      }
      if (current?.kind === 'file') {
        // A revision of a registered control is a normal discovery. Never
        // emit a whole-item tombstone for an earlier version of a live file.
        checks.push(current.version === version ? current : { ...current, registeredVersion: version });
      }
      else checks.push({ kind: 'unavailable', id,
        reason: 'control_' + disposition + '_' + createHash('sha256').update(version, 'utf8').digest('hex') });
    }
    return checks;
  }

  async function readReconciliationMetadata(rootId, id, version, shutdown) {
    if (!itemId.test(id ?? '') || id === config.sourceId || reserved.has(id) ||
        typeof version !== 'string' || !/^[ce]:.+$/.test(version) || version.length > 512 ||
        rootId !== config.sourceId) {
      throw new ConnectionError('reconciliation_delta_metadata_invalid');
    }
    const deadline = AbortSignal.timeout(45_000);
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
    const item = await readItem(id, signal);
    if ((config.machineIntake ? !acceptsOriginal(item?.name, item?.file?.mimeType) : item?.file?.mimeType !== 'application/pdf') ||
        item.folder || item.remoteItem || item.package) return null;
    const ancestors = await resolveAncestry(item, new Map(), signal, true);
    if (!ancestors?.includes(rootId)) return null;
    const file = reconciliationFile(item, ancestors);
    return file.version === version ? file : null;
  }

  function isReconciliationCursor(folderId, value) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > 8192 || !itemId.test(folderId)) return false;
    try {
      const url = new URL(value);
      const base = new URL(driveURL + '/items/' + folderId + '/children');
      if (url.origin !== graphOrigin || url.pathname !== base.pathname || url.username || url.password ||
          url.hash || !graphSkipToken(url)?.trim()) return false;
      if (!scopedDelta) return true;
      // A continuation must not inject a filter, a hidden expansion, or a
      // second token. Filtered children cannot establish a complete census.
      if (value.includes('#') || value.split('?', 1)[0] !== base.href) return false;
      const keys = new Set();
      for (const [name] of url.searchParams) {
        const key = name.toLowerCase();
        if (!['$select', '$top', '$skiptoken'].includes(key) || keys.has(key)) return false;
        keys.add(key);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function readReconciliationPage(rootId, folderId, cursor, signal, { includeUnavailable = false } = {}) {
    const ancestors = await folderAncestry(folderId, signal, includeUnavailable);
    if (!ancestors.includes(rootId) || (hrRoot && rootId !== config.sourceId)) throw new ConnectionError('reconciliation_folder_out_of_scope');
    const base = new URL(`${driveURL}/items/${folderId}/children`);
    // Depth-first checkpoints retain sibling IDs and one continuation per
    // level. Even with 512 queued delta folders, 300 * 14 + 512 fits 5,000.
    const selection = new URLSearchParams({ $top: fullTree ? '14' : '25', $select: childFields });
    function verifyCursor(value) {
      if (!isReconciliationCursor(folderId, value)) throw new ConnectionError('reconciliation_children_page_invalid');
    }
    if (cursor !== null) verifyCursor(cursor);
    const data = await get('reconciliation_children', cursor ?? `${base}?${selection}`, signal);
    const next = data?.['@odata.nextLink'] ?? null;
    if (next !== null) verifyCursor(next);
    if (next !== null && next === cursor || !Array.isArray(data?.value) || data.value.length > 100) {
      throw new ConnectionError('reconciliation_children_invalid');
    }
    const groups = new Map();
    for (const child of data.value) collectChild(groups, child, folderId, ancestors);
    const children = await resolveChildren(groups, folderId, signal);
    // A queued folder can move during listing or duplicate resolution.
    if (hrRoot && folderId !== rootId) await verifyListingAncestry(ancestors, signal);
    const entries = [];
    for (const child of children) {
      if (!(child.folder || child.file || child.remoteItem || child.package)) {
        if (includeUnavailable) entries.push({ unavailable: child.id, reason: 'source_metadata_unconfirmed' });
        continue;
      }
      if (child.remoteItem || child.package || (includeUnavailable && ancestors.length > ancestryLimit)) {
        if (includeUnavailable) entries.push({ unavailable: child.id, reason: 'source_location_unconfirmed' });
        continue;
      }
      if (child.folder) {
        entries.push({ folder: child.id });
        continue;
      }
      const file = includeUnavailable ? reconciliationChange(child, ancestors) : reconciliationFile(child, ancestors);
      entries.push(file.kind === 'unavailable' ? { unavailable: file.id, reason: file.reason } : { file });
    }
    return { entries, next };
  }

  async function readReconciliationFolder(folderId, { maxItems = 200, signal } = {}) {
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 5000) throw new ConnectionError('reconciliation_item_limit_invalid');
    const queue = [await folderAncestry(folderId, signal)];
    const pageBudget = { remaining: 512 };
    const visited = new Set([folderId]);
    const records = [];
    for (const ancestors of queue) {
      for (const child of await readChildren(ancestors, signal, pageBudget)) {
        if (visited.has(child.id) || visited.size > maxItems || ancestors.length > 32) {
          throw new ConnectionError('reconciliation_inventory_bound_or_repeated_item');
        }
        visited.add(child.id);
        if (child.folder) {
          queue.push([child.id, ...ancestors]);
        } else if (child.file) {
          const tag = child.cTag || child.eTag;
          if (typeof child.file.mimeType !== 'string' || typeof tag !== 'string' || !tag ||
              typeof child.eTag !== 'string' || !child.eTag || !Number.isSafeInteger(child.size) || child.size < 0) {
            throw new ConnectionError('reconciliation_file_metadata_invalid');
          }
          records.push({ id: child.id, name: child.name, version: `${child.cTag ? 'c' : 'e'}:${tag}`,
            etag: child.eTag, mime: child.file.mimeType, size: child.size, ancestors });
        }
      }
    }
    return records;
  }

  async function downloadApprovedBytes(id, expectedSize, signal, requireFullResponse = false) {
    let response;
    try {
      const token = await acquireToken(signal);
      response = await fetch(`${driveURL}/items/${id}/content`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}` }, redirect: 'manual', signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        const target = new URL(location);
        if (target.origin !== downloadOrigin || target.username || target.password || target.hash) {
          throw new ConnectionError('pilot_download_destination_invalid');
        }
        response = await fetch(target, { method: 'GET', redirect: 'error', signal });
      }
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      throw new ConnectionError('pilot_download_unavailable');
    }
    if (!response.ok || !response.body || (requireFullResponse && (response.status !== 200 || response.redirected))) {
      await response.body?.cancel().catch(() => {});
      throw new ConnectionError('pilot_download_unavailable');
    }
    // One bounded allocation, even with many small chunks. Never retain a partial original.
    const bytes = Buffer.alloc(expectedSize);
    let size = 0;
    for await (const chunk of response.body) {
      if (chunk.byteLength > expectedSize - size) throw new ConnectionError('pilot_size_changed');
      bytes.set(chunk, size);
      size += chunk.byteLength;
    }
    return bytes.subarray(0, size);
  }

  async function readApprovedPdf(id, etag, shutdown, version, requiredFolder) {
    if (!itemId.test(id)) throw new ConnectionError('pilot_item_invalid');
    if (version === undefined && !etag) throw new ConnectionError('pilot_source_unverified');
    const deadline = AbortSignal.timeout(45_000);
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
    const first = await readItem(id, signal);
    const observedVersion = first && (first.cTag ? `c:${first.cTag}` : `e:${first.eTag}`);
    const ancestry = first && await resolveAncestry(first, new Map(), signal);
    if (first?.file?.mimeType !== 'application/pdf' || typeof first.eTag !== 'string' || !first.eTag ||
        (version !== undefined && observedVersion !== version) ||
        (etag !== undefined && first.eTag !== etag) ||
        !Number.isSafeInteger(first.size) || first.size < 1 || first.size > maxApprovedBytes ||
        (!ancestry || (requiredFolder && !ancestry.includes(requiredFolder)))) {
      throw new ConnectionError('pilot_source_unverified');
    }

    const bytes = await downloadApprovedBytes(id, first.size, signal);
    const last = await readItem(id, signal);
    const currentAncestry = last && await resolveAncestry(last, new Map(), signal);
    if (bytes.length !== first.size || last?.size !== first.size || last.eTag !== first.eTag || last.cTag !== first.cTag || last.name !== first.name ||
        last.parentReference?.id !== first.parentReference.id || !currentAncestry ||
        (requiredFolder && !currentAncestry.includes(requiredFolder))) {
      throw new ConnectionError('pilot_source_changed');
    }
    return { name: first.name, bytes };
  }

  // The employee lifecycle checks the signed authorization and the original hash.
  async function readReconciliationFile(record, folderId, shutdown) {
    const { id, version, etag, mime, size } = record ?? {};
    if (config.isRegisteredControlVersion?.(id, version)) {
      throw new ConnectionError('reconciliation_file_binding_invalid');
    }
    if (typeof id !== 'string' || !itemId.test(id) || id === config.sourceId || reserved.has(id) ||
        typeof folderId !== 'string' || !itemId.test(folderId) || reserved.has(folderId) || id === folderId ||
        (hrRoot && (folderId !== config.sourceId || !Array.isArray(record.ancestors) ||
          record.ancestors.at(-1) !== config.sourceId || record.ancestors.some(ancestor => reserved.has(ancestor)))) ||
        typeof version !== 'string' || !/^[ce]:[^\u0000-\u001f\u007f]{1,510}$/u.test(version) ||
        typeof etag !== 'string' || !etag.trim() || etag === '*' || etag.length > 512 || /[\u0000-\u001f\u007f]/u.test(etag) ||
        !acceptsOriginal(record.name, mime) || !Number.isSafeInteger(size) || size < 1 || size > reconciliationLimit) {
      throw new ConnectionError('reconciliation_file_binding_invalid');
    }
    const deepSource = fullTree && record.ancestors.length > 32;
    const deadline = AbortSignal.timeout(deepSource ? 240_000 : size > maxApprovedBytes ? 150_000 : 45_000);
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;

    async function readBoundFile() {
      const item = await readItem(id, signal);
      if (item?.file?.mimeType !== mime || !acceptsOriginal(item.name, mime) || item.folder || item.remoteItem || item.package ||
          item.eTag !== etag || item.size !== size) return null;
      const ancestors = await resolveAncestry(item, new Map(), signal, true);
      if (!ancestors?.includes(folderId) || (hrRoot && (ancestors.length !== record.ancestors.length ||
          ancestors.some((id, index) => id !== record.ancestors[index])))) return null;
      const file = reconciliationFile(item, ancestors);
      return file.version === version ? file : null;
    }

    const first = await readBoundFile();
    if (!first) throw new ConnectionError('reconciliation_file_unverified');
    const bytes = await downloadApprovedBytes(id, size, signal, true);
    const last = await readBoundFile();
    if (bytes.length !== size || !last || last.name !== first.name || last.ancestors.length !== first.ancestors.length ||
        last.ancestors.some((ancestor, index) => ancestor !== first.ancestors[index])) {
      throw new ConnectionError('reconciliation_file_changed');
    }
    const signature = imageSignatures.get(mime);
    const matchesSignature = signature ? bytes.subarray(0, signature.length).equals(signature)
      : mime === 'application/pdf' ? /%PDF-\d\.\d/.test(bytes.subarray(0, 1024).toString('latin1')) && bytes.subarray(-8192).includes('%%EOF')
      : matchesMachineDocument(bytes, mime);
    if (!matchesSignature) throw new ConnectionError('reconciliation_file_signature_invalid');
    return { name: first.name, bytes };
  }

  return {
    verifyFolders,
    verifySource,
    isDeltaCursor: validDeltaCursor,
    isReconciliationCursor,
    readChangePage,
    inventoryWindowUnchanged,
    isRegisteredControlVersion: config.isRegisteredControlVersion,
    readRegisteredControls,
    readReconciliationFolder,
    readReconciliationPage,
    readReconciliationMetadata,
    readReconciliationFile,
    readReconciliationPdf: (record, folderId, signal) => readApprovedPdf(record.id, record.etag, signal, record.version, folderId),
    async reconciliationSubfolders(folderId, signal) {
      const ancestors = await folderAncestry(folderId, signal);
      return (await readChildren(ancestors, signal, { remaining: 20 }))
        .filter(child => child.folder).map(({ id, name }) => ({ id, name }));
    },
    readApprovedPdf,
    readDiscoveredPdf: (id, version, signal, etag) => {
      if (typeof version !== 'string' || !/^[ce]:.+$/.test(version)) {
        throw new ConnectionError('pilot_source_version_invalid');
      }
      return readApprovedPdf(id, etag, signal, version);
    },
    async probe() {
      if (scopedDelta) {
        await verifySource();
        await readDeltaPage(null);
        return { source: 'verified', ...(hrRoot ? { index: 'verified' } : {}), delta: 'verified' };
      }
      await verifyFolders();
      const query = new URLSearchParams({ token: 'latest', $select: 'id,parentReference,deleted' });
      const delta = await get('delta_cursor', `${driveURL}/root/delta?${query}`);
      if (!Array.isArray(delta?.value) || delta.value.length !== 0 || delta['@odata.nextLink'] ||
          !isDeltaCursor(delta['@odata.deltaLink'], config.driveId, graphOrigin)) {
        throw new ConnectionError('delta_cursor_invalid');
      }
      return { source: 'verified', index: 'verified', delta: 'verified' };
    },
  };
}
