import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { entraCredentialFailure } from './connection.mjs';

const graphOrigin = 'https://graph.microsoft.com';
const selection = 'id,name,parentReference,sharepointIds,file,folder,deleted,remoteItem,package,size,cTag,eTag';
const observationFields = new Set(selection.toLowerCase().split(','));
const itemId = /^[A-Za-z0-9_!-]{1,256}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const graphFields = ['root','pilot','index','catalog','drive'];

class ObservationError extends Error {
  constructor(code, retrySeconds = 60) {
    super(code);
    this.retrySeconds = retrySeconds;
  }
}

function requireThat(value, code) {
  if (!value) throw new ObservationError(code);
}

export function bindInventory(scope, env) {
  requireThat(typeof scope?.site === 'string' && typeof env?.GRAPH_SITE_ID === 'string', 'source_site_mismatch');
  const parts = scope.site.toLowerCase().split(',');
  requireThat(parts.length === 3 && /^[a-z0-9-]+\.sharepoint\.com$/.test(parts[0]) &&
    uuid.test(parts[1]) && uuid.test(parts[2]), 'source_site_mismatch');
  requireThat(uuid.test(scope.tenant) && uuid.test(scope.client) &&
    graphFields.every(key => typeof scope[key] === 'string' && itemId.test(scope[key])) &&
    new Set([scope.root,scope.pilot,scope.catalog,scope.index]).size === 4, 'source_identity_mismatch');
  requireThat(scope.tenant === env.GRAPH_TENANT_ID && scope.client === env.GRAPH_CLIENT_ID &&
    scope.drive === env.GRAPH_DRIVE_ID && scope.site.toLowerCase() === env.GRAPH_SITE_ID.toLowerCase(),
    'source_binding_mismatch');
  // The observer always reads the registered HR root. The Intake source may still be its pilot child.
  if (env.DMS_FOUR_INTAKE_SCOPE === 'hr_root') {
    requireThat(scope.root === env.GRAPH_SOURCE_FOLDER_ID && scope.root === env.GRAPH_HR_ROOT_FOLDER_ID &&
      scope.index === env.GRAPH_INDEX_FOLDER_ID && scope.catalog === env.GRAPH_CATALOG_FOLDER_ID &&
      env.GRAPH_PILOT_FOLDER_ID === undefined, 'source_binding_mismatch');
  } else {
    requireThat(env.DMS_FOUR_INTAKE_SCOPE === 'pilot' && scope.pilot === env.GRAPH_SOURCE_FOLDER_ID &&
      scope.pilot === env.GRAPH_PILOT_FOLDER_ID && env.GRAPH_HR_ROOT_FOLDER_ID === undefined &&
      env.GRAPH_CATALOG_FOLDER_ID === undefined &&
      (env.GRAPH_INDEX_FOLDER_ID === undefined || scope.index === env.GRAPH_INDEX_FOLDER_ID), 'source_binding_mismatch');
  }
  return { ...scope, tenantSite:parts[1], tenantWeb:parts[2], host:parts[0] };
}

export function scopedCursor(value, scope, terminal) {
  const path = '/v1.0/drives/' + scope.drive + '/items/' + scope.root + '/delta';
  requireThat(typeof value === 'string' && value.length <= 12288 &&
    value.startsWith(graphOrigin+path+'?') && value.lastIndexOf('?')===graphOrigin.length+path.length &&
    !/[#\u0000-\u0020\u007f]/.test(value), 'bound_delta_cursor_invalid');
  let url;
  try { url = new URL(value); } catch { throw new ObservationError('bound_delta_cursor_invalid'); }
  const entries = [...url.searchParams.keys()].map(k=>k.toLowerCase());
  const allowed = new Set(['$select','token','$deltatoken','$skiptoken','skiptoken']);
  const cursorKeys = entries.filter(k=>k !== '$select');
  const selected = [...url.searchParams].find(([name])=>name.toLowerCase()==='$select')?.[1];
  requireThat(url.origin === graphOrigin && !url.username && !url.password && !url.hash && url.pathname === path &&
    (selected===undefined || selected.toLowerCase().split(',').every(field=>observationFields.has(field))) &&
    entries.every(k=>allowed.has(k)) && new Set(entries).size === entries.length && cursorKeys.length === 1,
    'bound_delta_cursor_invalid');
  const key = cursorKeys[0];
  const token = [...url.searchParams].find(([name])=>name.toLowerCase()===key)[1];
  requireThat(typeof token === 'string' && token.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(token) &&
    !/^'?latest'?$/i.test(token.trim()) &&
    (terminal === undefined || (terminal ? ['token','$deltatoken'].includes(key) : ['token','$skiptoken','skiptoken'].includes(key))),
    'bound_delta_cursor_invalid');
  return value;
}

// Graph can omit identity fields on deletions. When supplied, each must agree
// with the registered site, including both forms of the parent site reference.
function matchesSource(item, scope) {
  const parent = item.parentReference ?? {};
  const ids = item.sharepointIds ?? {};
  const matches = (value, expected) => typeof value === 'string' && value.toLowerCase() === expected;
  if (parent.driveId != null && parent.driveId !== scope.drive) return false;
  if (parent.siteId != null && !matches(parent.siteId, scope.tenantSite) &&
      !matches(parent.siteId, scope.site.toLowerCase())) return false;
  if ((ids.tenantId != null && !matches(ids.tenantId, scope.tenant.toLowerCase())) ||
      (ids.siteId != null && !matches(ids.siteId, scope.tenantSite)) ||
      (ids.webId != null && !matches(ids.webId, scope.tenantWeb))) return false;
  if (ids.siteUrl == null) return true;
  if (typeof ids.siteUrl !== 'string' || !URL.canParse(ids.siteUrl)) return false;
  const url = new URL(ids.siteUrl);
  return url.protocol === 'https:' && url.origin === 'https://' + scope.host && !url.username && !url.password;
}

function toRow(item, scope) {
  const id = item.id;
  const row = { id:digest(id),parent:null,kind:'deleted',version:null,name:null,bytes:0 };
  const p = item.parentReference ?? {};
  if (item.deleted) return row;
  if (id!==scope.root) {
    requireThat(typeof p.id === 'string' && itemId.test(p.id), 'source_parent_invalid');
    row.parent=digest(p.id);
  }
  requireThat(typeof item.name==='string' && item.name.length>0 && item.name.length<=1024, 'source_name_invalid');
  row.name=digest(item.name);
  row.kind=(item.remoteItem || item.package || (item.file && item.folder)) ? 'other' : item.folder ? 'folder' : item.file ? 'file' : 'other';
  if (row.kind==='file') {
    const tag=typeof item.cTag==='string' && item.cTag ? 'c:'+item.cTag :
      typeof item.eTag==='string' && item.eTag ? 'e:'+item.eTag : null;
    requireThat(tag && tag.length<=4096 && Number.isSafeInteger(item.size) && item.size>=0,'source_version_invalid');
    row.version=digest(tag);
    row.bytes=item.size;
  }
  return row;
}

async function boundedJson(response, limit) {
  if (Number(response.headers.get('content-length')||0)>limit || !response.body) throw new ObservationError('response_bound_exceeded');
  const reader=response.body.getReader();
  const chunks=[];
  let length=0;
  try {
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      length+=value.byteLength;
      if (length>limit) throw new ObservationError('response_bound_exceeded');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks,length).toString('utf8'));
  } catch (error) {
    await reader.cancel().catch(()=>{});
    if (error instanceof ObservationError) throw error;
    throw new ObservationError('invalid_provider_response');
  } finally { reader.releaseLock(); }
}

export function makeInventoryGraph(env,{fetchImpl=globalThis.fetch,now=Date.now,openingCandidate}={}) {
  let cached=null;
  async function fetchJson(url, init, type, limit, assertCurrent) {
    let response;
    init.signal?.throwIfAborted();
    assertCurrent?.();
    try { response=await fetchImpl(url,{...init,redirect:'error'}); }
    catch { throw new ObservationError(type+'_transport'); }
    if (!response.ok) {
      const retry=response.headers.get('retry-after');
      let seconds=60;
      if (retry) {
        const n=/^[0-9]+$/.test(retry) ? Number(retry) : Math.ceil((Date.parse(retry)-now())/1000);
        if(Number.isFinite(n)) seconds=Math.max(1,Math.min(604800,n));
      }
      const credentialFailure=type==='entra' && !response.redirected && (!response.url || response.url===url)
        ? await entraCredentialFailure(response) : null;
      await response.body?.cancel().catch(()=>{});
      if (response.status===401) cached=null;
      if (credentialFailure) throw new ObservationError(credentialFailure,Math.max(300,seconds));
      throw new ObservationError(type+'_http_'+response.status,seconds);
    }
    return boundedJson(response,limit);
  }
  async function getToken(s,signal,assertCurrent) {
    if(cached && cached.tenant===s.tenant && cached.client===s.client && cached.until>now()) return cached.value;
    const body=new URLSearchParams({grant_type:'client_credentials',scope:graphOrigin+'/.default',client_id:s.client,client_secret:env.GRAPH_CLIENT_SECRET});
    const v=await fetchJson('https://login.microsoftonline.com/'+s.tenant+'/oauth2/v2.0/token',
      {method:'POST',body,signal},'entra',128000,assertCurrent);
    let claims;
    try { claims=JSON.parse(Buffer.from(v.access_token.split('.')[1],'base64url').toString('utf8')); }
    catch { throw new ObservationError('graph_identity_mismatch'); }
    requireThat(typeof v.token_type==='string' && v.token_type.toLowerCase()==='bearer' &&
      claims?.tid===s.tenant && (claims.appid??claims.azp)===s.client &&
      (claims.azp==null || claims.azp===s.client) && claims.scp==null &&
      [graphOrigin,'00000003-0000-0000-c000-000000000000'].includes(claims.aud) &&
      Array.isArray(claims.roles) && claims.roles.length===1 && claims.roles[0]==='Files.SelectedOperations.Selected' &&
      Number.isFinite(v.expires_in) && v.expires_in>60,'graph_identity_mismatch');
    cached={tenant:s.tenant,client:s.client,value:v.access_token,until:now()+Math.min(v.expires_in-60,3000)*1000};
    return cached.value;
  }
  return {
    async page(s,signal,assertCurrent) {
      const itemBase=graphOrigin+'/v1.0/drives/'+s.drive+'/items/';
      const url=s.cursor===null ? itemBase+s.root+'/delta?$select='+selection : scopedCursor(s.cursor,s);
      const token=await getToken(s,signal,assertCurrent);
      const headers={Authorization:'Bearer '+token,Prefer:'odata.maxpagesize=200'};
      // Reverify the exact container and three direct-folder pins before publishing another page.
      for(const key of ['root','pilot','index','catalog']) {
        const row=await fetchJson(itemBase+s[key]+'?$select=id,name,folder,file,remoteItem,package,deleted,parentReference,sharepointIds',
          {method:'GET',headers,signal},'graph_pin',256000,assertCurrent);
        const sp=row.sharepointIds||{};
        requireThat(row.id===s[key] && row.folder && !row.remoteItem && !row.package && !row.deleted && !row.file &&
          row.parentReference?.driveId===s.drive &&
          sp.siteId != null && sp.webId != null && sp.siteUrl != null && matchesSource(row, s) &&
          (key==='root'||row.parentReference.id===s.root) &&
          (key!=='root'||row.name==='Human Resources') && (key!=='index'||row.name?.toLowerCase()==='_agentindex') &&
          (key!=='catalog'||row.name?.toLowerCase()==='_document_catalog'),'source_folder_mismatch');
      }
      const page=await fetchJson(url,{method:'GET',headers,signal},'graph',4194304,assertCurrent);
      const next=page['@odata.nextLink'],final=page['@odata.deltaLink'];
      const terminal=final!=null;
      requireThat(Array.isArray(page.value) && page.value.length<=600 && (next!=null)!==terminal,'invalid_graph_page');
      const cursor=scopedCursor(terminal ? final : next,s,terminal);
      // An unchanged terminal cursor is valid on an idle poll. A next page must advance.
      requireThat(terminal || cursor!==s.cursor,'invalid_graph_page');
      // Check every supplied identity, including superseded rows. Only the
      // final occurrence describes the metadata to publish for that item.
      const latest=new Map();
      for(const item of page.value) {
        requireThat(typeof item?.id==='string' && itemId.test(item.id), 'source_item_invalid');
        requireThat(matchesSource(item,s), 'source_item_scope_mismatch');
        latest.set(item.id,item);
      }
      const items=Array.from(latest.values(),item=>{
        const row=toRow(item,s);
        if (openingCandidate && row.kind==='file') row.supported=openingCandidate(item,s.root)===true;
        return row;
      });
      return {cursor,terminal,items};
    }
  };
}

export async function inventoryTick({db,graph,env,signal,makeLease=randomUUID,assertCurrent}) {
  if(signal.aborted) return {state:'stopping'};
  // A denied dispatch invalidates this lease even if the next check would pass.
  let revoked=false;
  function checkPermit() {
    try {
      const active=assertCurrent?.();
      requireThat(active===undefined || active===true,'inventory_permit_expired');
    } catch(error) {
      revoked=true;
      throw error;
    }
  }
  checkPermit();
  const lease=makeLease();
  let read;
  try {
    read=await db('claim',lease);
  } catch {
    if(signal.aborted) return {state:'stopping'};
    checkPermit();
    return {state:'unavailable',operation:'claim',reason:'inventory_operation_unconfirmed'};
  }
  if(read.state!=='claimed') return {state:read.state};
  try {
    const scope=Object.freeze(bindInventory(read,env));
    const mode=env.DMS_FOUR_INTAKE_SCOPE;
    const checkPage = () => {
      checkPermit();
      // A live permit does not make a changed source registration safe.
      requireThat(env.DMS_FOUR_INTAKE_SCOPE===mode,'source_binding_mismatch');
      bindInventory(scope,env);
    };
    const page=await graph.page(scope,AbortSignal.any([signal,AbortSignal.timeout(75000)]),checkPage);
    if(signal.aborted) return {state:'stopping'};
    checkPage();
    const ack=await db('page',lease,scope.revision,page);
    return {state:ack.state,terminal:ack.terminal===true,items:page.items.length};
  } catch (error) {
    if(signal.aborted) return {state:'stopping'};
    if(revoked) throw error;
    checkPermit();
    const code=error instanceof ObservationError ? error.message : 'inventory_operation_unconfirmed';
    // On an uncertain commit the old revision and lease cannot affect the winner.
    const reset=code==='graph_http_410' && read.cursor!==null;
    const operation=reset?'resync':'retry';
    try {
      await db(operation,lease,read.revision,{error:code,retrySeconds:error.retrySeconds||60});
    } catch {
      if(signal.aborted) return {state:'stopping'};
      checkPermit();
      // Preserve the local, classified Graph failure even when recording
      // it fails. Do not report an unconfirmed retry as durably scheduled.
      return {state:'unavailable',operation,reason:code};
    }
    return {state:'deferred',reason:code};
  }
}

export function createInventoryDatabase(request) {
  return (operation, lease, revision = null, page = {}) => {
    const observation = { operation, lease };
    if (operation !== 'claim') observation.revision = revision;
    if (operation === 'page') Object.assign(observation, { cursor: page.cursor, terminal: page.terminal, items: page.items });
    if (operation === 'retry' || operation === 'resync') {
      const safe = /^(graph_http_(400|401|403|404|410|429|500|502|503|504)|inventory_operation_unconfirmed)$/.test(page.error);
      Object.assign(observation, {error: safe ? page.error : 'source_check_unavailable', retrySeconds: page.retrySeconds});
    }
    return request('inventory_observe', { observation }, 35000);
  };
}

export async function startRootInventory({env,signal,report,runInventory}) {
  if (env.DMS_HR_INVENTORY_ENABLED!=='1') return;
  requireThat(env.AGENT_MODE==='dms_intake' && env.DMS_FOUR_WORKER_LIVE_ORIGINS==='1' &&
    (env.DMS_FOUR_WORKER_GRAPH_ORIGIN===undefined || env.DMS_FOUR_WORKER_GRAPH_ORIGIN===graphOrigin) &&
    typeof runInventory==='function' && env.GRAPH_CLIENT_SECRET?.trim(), 'observer_configuration_invalid');
  const graph=makeInventoryGraph(env);
  while(!signal.aborted) {
    try {
      // Keep the control revision busy from claim through acknowledgement, including all Graph reads.
      const result=await runInventory((request,assertCurrent)=>{
        requireThat(typeof request==='function' && typeof assertCurrent==='function','observer_configuration_invalid');
        return inventoryTick({db:createInventoryDatabase(request),graph,env,signal,assertCurrent});
      });
      if(['committed','deferred','unavailable'].includes(result.state)) report('dms_intake_root_inventory',result);
    } catch { if(!signal.aborted) report('dms_intake_root_inventory',{state:'unavailable'}); }
    if(!signal.aborted) await delay(15000,undefined,{signal}).catch(()=>{});
  }
}
