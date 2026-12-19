import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {bindInventory,createInventoryDatabase,inventoryTick,makeInventoryGraph,scopedCursor,startRootInventory} from './root-inventory.mjs';

const site='33333333-3333-4333-8333-333333333333',web='44444444-4444-4444-8444-444444444444';
const tenant='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222';
const s={tenant,client,root:'root',drive:'drive',pilot:'pilot',index:'index',catalog:'catalog',site:'example.sharepoint.com,'+site+','+web,revision:'7',cursor:null};
const shared={GRAPH_TENANT_ID:tenant,GRAPH_CLIENT_ID:client,GRAPH_DRIVE_ID:'drive',GRAPH_SITE_ID:s.site,GRAPH_CLIENT_SECRET:'fixture'};
const env={...shared,DMS_FOUR_INTAKE_SCOPE:'pilot',GRAPH_SOURCE_FOLDER_ID:'pilot',GRAPH_PILOT_FOLDER_ID:'pilot'};
const hr={...shared,DMS_FOUR_INTAKE_SCOPE:'hr_root',GRAPH_SOURCE_FOLDER_ID:'root',GRAPH_HR_ROOT_FOLDER_ID:'root',
 GRAPH_INDEX_FOLDER_ID:'index',GRAPH_CATALOG_FOLDER_ID:'catalog'};
const live={...hr,AGENT_MODE:'dms_intake',DMS_HR_INVENTORY_ENABLED:'1',DMS_FOUR_WORKER_LIVE_ORIGINS:'1'};
const scope=bindInventory(s,env);const origin='https://graph.microsoft.com/v1.0/drives/drive/items/root/delta?';
const signal=new AbortController().signal;
function mockGraph({value=[],pinSwap=false,pinSiteUrl='https://example.sharepoint.com/sites/fixture',graphCode=200,pinCode=200,tokenRoles=['Files.SelectedOperations.Selected'],tokenClaims={},next,final=origin+'token=done',retryAfter}={}) {
 const requests=[];
 const appToken='fake.'+Buffer.from(JSON.stringify({tid:tenant,appid:client,aud:'https://graph.microsoft.com',roles:tokenRoles,...tokenClaims})).toString('base64url')+'.fixture';
 const fetchImpl=async(input,init)=>{
   const url=new URL(input);requests.push({path:url.pathname,verb:init.method,redirect:init.redirect});
   if(url.hostname==='login.microsoftonline.com')return Response.json({token_type:'bearer',expires_in:1200,access_token:appToken});
   if(url.pathname.endsWith('/delta')){
     if(graphCode!==200)return new Response('',{status:graphCode,headers:retryAfter?{'Retry-After':retryAfter}:{}});
     return Response.json({value,...(next!=null?{'@odata.nextLink':next}:{}),...(final!=null?{'@odata.deltaLink':final}:{})});
   }
   if(pinCode!==200)return new Response('',{status:pinCode});
   const id=url.pathname.split('/').at(-1),name={root:'Human Resources',pilot:'Employee directory',index:'_AgentIndex',catalog:'_Document_Catalog'}[id];
   return Response.json({id,name,folder:{},parentReference:{driveId:'drive',id:pinSwap&&id==='index'?'elsewhere':'root'},
     sharepointIds:{siteId:site,webId:web,siteUrl:pinSiteUrl}});
 };
 return {graph:makeInventoryGraph(env,{fetchImpl}),requests,fetchImpl};
}
function file(id,name='private-person-name.pdf',tag='v1') {
 return {id,name,file:{mimeType:'application/pdf'},parentReference:{id:'pilot',driveId:'drive'},eTag:tag,size:70};
}
test('an exact bound delta persists hashes and last occurrence; names and raw IDs never leave page normalization',async()=>{
 const {graph,requests}=mockGraph({value:[file('sensitive-raw-id'),file('sensitive-raw-id','private-person-name.pdf','v2'),{id:'gone',deleted:{}}]});
 const result=await graph.page(scope,signal);
 assert.equal(result.items.length,2);assert.equal(result.items[0].kind,'file');assert.equal(result.items[0].version.length,64);
 assert.equal(result.items[1].kind,'deleted');assert.equal(result.terminal,true);
 assert.doesNotMatch(JSON.stringify(result.items),/sensitive-raw-id|private-person-name|gone|\.pdf|v2/);
 assert.deepEqual(requests.map(r=>r.verb),['POST','GET','GET','GET','GET','GET']);
 assert.equal(requests.filter(r=>r.path.includes('/content')).length,0);assert.ok(requests.every(r=>r.redirect==='error'));
});
test('only the exact root and authorized client, site and pilot may be used',()=>{
 for(const change of [{drive:'other'},{root:'pilot'},{site:'other.example.com,'+site+','+web},{client:tenant},{pilot:'other'}])
   assert.throws(()=>bindInventory({...s,...change},env));
});
test('pilot and HR root use distinct, explicit release pins while observing the same registered tree',()=>{
 assert.deepEqual(bindInventory(s,hr),scope);
 assert.deepEqual(bindInventory(s,{...env,GRAPH_INDEX_FOLDER_ID:'index'}),scope);
 for(const change of [{DMS_FOUR_INTAKE_SCOPE:undefined},{DMS_FOUR_INTAKE_SCOPE:'other'},{GRAPH_PILOT_FOLDER_ID:undefined},
   {GRAPH_PILOT_FOLDER_ID:'sibling'},{GRAPH_SOURCE_FOLDER_ID:'root'},{GRAPH_HR_ROOT_FOLDER_ID:'root'},
   {GRAPH_CATALOG_FOLDER_ID:'catalog'},{GRAPH_INDEX_FOLDER_ID:'other'}])
   assert.throws(()=>bindInventory(s,{...env,...change}),/source_binding_mismatch/);
 for(const change of [{GRAPH_PILOT_FOLDER_ID:'pilot'},{GRAPH_SOURCE_FOLDER_ID:'pilot'},{GRAPH_HR_ROOT_FOLDER_ID:undefined},
   {GRAPH_HR_ROOT_FOLDER_ID:'sibling'},{GRAPH_INDEX_FOLDER_ID:'catalog'},{GRAPH_CATALOG_FOLDER_ID:'index'},
   {GRAPH_INDEX_FOLDER_ID:undefined},{GRAPH_CATALOG_FOLDER_ID:undefined},{DMS_FOUR_INTAKE_SCOPE:'pilot'}])
   assert.throws(()=>bindInventory(s,{...hr,...change}),/source_binding_mismatch/);
 for(const key of ['root','index','catalog','pilot','drive']) for(const invalid of [undefined,null,123,{},['id']])
   assert.throws(()=>bindInventory({...s,[key]:invalid},hr),/source_identity_mismatch/);
});
test('origin-preserving query data and role/anchor authorization are required',async()=>{
 for(const url of [origin.replace('graph.microsoft.com','elsewhere.invalid')+'token=a',origin.replace('/root/','/sibling/')+'token=a',
   origin+'token=latest',origin+'token=1&$expand=sensitive',origin+'token=a&token=b',origin+'token=x#bad',
   origin.replace('graph.microsoft.com','user:secret@graph.microsoft.com')+'token=a']) assert.throws(()=>scopedCursor(url,scope));
 assert.equal(scopedCursor(origin+'$select=id&$skipToken=abc',scope,false),origin+'$select=id&$skipToken=abc');
 await assert.rejects(mockGraph({tokenRoles:['Files.Read.All']}).graph.page(scope,signal),/identity_mismatch/);
 await assert.rejects(mockGraph({pinSwap:true}).graph.page(scope,signal),/folder_mismatch/);
});
test('observer rejects delegated or contradictory app identities before Graph and never reuses a different principal',async()=>{
 for(const tokenClaims of [{scp:'Files.Read'},{azp:tenant},{appid:'',azp:client}]){
   const {graph,requests}=mockGraph({tokenClaims});
   await assert.rejects(graph.page(scope,signal),/graph_identity_mismatch/);
   assert.deepEqual(requests.map(r=>r.verb),['POST']);
 }
 const {graph,requests}=mockGraph({tokenClaims:{appid:undefined,azp:client}});
 await graph.page(scope,signal);
 await graph.page(scope,signal);
 assert.equal(requests.filter(r=>r.verb==='POST').length,1);
 for(const change of [{client:tenant},{tenant:client}]){
   const before=requests.length;
   await assert.rejects(graph.page({...scope,...change},signal),/graph_identity_mismatch/);
   assert.deepEqual(requests.slice(before).map(r=>r.verb),['POST']);
 }
});
test('a later valid delta occurrence supersedes incomplete metadata without accepting an earlier foreign row',async()=>{
 const last=file('same');
 const partial={id:'same',file:{},parentReference:{driveId:s.drive}};
 const {items}=await mockGraph({value:[partial,last]}).graph.page(scope,signal);
 assert.deepEqual(items,(await mockGraph({value:[last]}).graph.page(scope,signal)).items);
 await assert.rejects(mockGraph({value:[last,partial]}).graph.page(scope,signal),/source_parent_invalid/);
 await assert.rejects(mockGraph({value:[{...partial,parentReference:{driveId:'foreign'}},last]}).graph.page(scope,signal),
   /source_item_scope_mismatch/);
});
test('delta rows with foreign site/drive, broken version or wrong terminal URL cannot commit',async()=>{
 for(const input of [{...file('a'),sharepointIds:{siteId:'x'}},{...file('a'),parentReference:{id:'p',driveId:'b'}},{...file('a'),eTag:null}])
   await assert.rejects(mockGraph({value:[input]}).graph.page(scope,signal));
 await assert.rejects(mockGraph({next:origin+'$skiptoken=a'}).graph.page(scope,signal),/invalid_graph_page/);
 await assert.rejects(mockGraph({final:origin+'$skiptoken=a'}).graph.page(scope,signal),/bound_delta_cursor_invalid/);
});
test('a repeating continuation defers the page without advancing the checkpoint',async()=>{
 const cursor=origin+'$skiptoken=unchanged';
 const calls=[];
 const db=async op=>{calls.push(op);return op==='claim'?{...s,state:'claimed',cursor}:{state:'deferred'};};
 const {graph}=mockGraph({value:[file('repeated')],next:cursor,final:null});
 const ack=await inventoryTick({db,graph,env,signal});
 assert.deepEqual(calls,['claim','retry']);
 assert.deepEqual(ack,{state:'deferred',reason:'invalid_graph_page'});
 await assert.rejects(mockGraph({next:''}).graph.page(scope,signal),/invalid_graph_page/);
 const advanced=await mockGraph({next:origin+'$skiptoken=new',final:null}).graph.page({...scope,cursor},signal);
 assert.equal(advanced.terminal,false);
 assert.equal(advanced.cursor,origin+'$skiptoken=new');
 const idle=await mockGraph().graph.page({...scope,cursor:origin+'token=done'},signal);
 assert.equal(idle.terminal,true);
 assert.equal(idle.cursor,origin+'token=done');
});
test('explicit tenant, site reference and HTTPS origin must match even on otherwise valid rows',async()=>{
 for(const pinSiteUrl of ['http://example.sharepoint.com/sites/fixture','https://example.sharepoint.com:8443/sites/fixture',
   'blob:https://example.sharepoint.com/fixture'])
   await assert.rejects(mockGraph({pinSiteUrl}).graph.page(scope,signal),/source_folder_mismatch/);
 const ids={tenantId:tenant,siteId:site,webId:web,siteUrl:'https://example.sharepoint.com/sites/fixture'};
 const record={...file('current'),sharepointIds:ids};
 for(const siteId of [site,s.site.toUpperCase()]){
   const row={...record,parentReference:{...record.parentReference,siteId}};
   const page=await mockGraph({value:[row]}).graph.page(scope,signal);
   assert.equal(page.items[0].kind,'file');
 }
 for(const change of [
   {parentReference:{...record.parentReference,siteId:tenant}},
   {sharepointIds:{...ids,tenantId:client}},
   {sharepointIds:{...ids,siteUrl:'https://another.sharepoint.com/sites/fixture'}},
   {sharepointIds:{...ids,siteUrl:'broken'}},
 ]) await assert.rejects(mockGraph({value:[{...record,...change}]}).graph.page(scope,signal),/source_item_scope_mismatch/);
});
test('a foreign tombstone prevents publishing the entire delta page',async()=>{
 for(const foreign of [
   {parentReference:{driveId:'other-drive'}},
   {parentReference:{driveId:s.drive,siteId:client}},
   {parentReference:{siteId:'elsewhere.sharepoint.com,'+site+','+web}},
   {sharepointIds:{tenantId:client}},
   {sharepointIds:{siteUrl:'https://another.sharepoint.com/sites/fixture'}},
   {sharepointIds:{siteId:tenant,webId:web}},
   {sharepointIds:{siteId:site,webId:client}},
 ]){
   const {graph}=mockGraph({value:[file('same-id'),{id:'same-id',deleted:{},...foreign}]});
   const calls=[];
   const db=async op=>{calls.push(op);return op==='claim'?{...s,state:'claimed'}:{state:'deferred'};};
   const ack=await inventoryTick({db,graph,env,signal});
   assert.deepEqual(calls,['claim','retry']);
   assert.deepEqual(ack,{state:'deferred',reason:'source_item_scope_mismatch'});
 }
});
test('sparse and matching tombstones need no parent item or name',async()=>{
 const {graph}=mockGraph({value:[
   {id:'deleted-sparse',deleted:{}},
   {id:'deleted-matching',deleted:{},parentReference:{driveId:s.drive},sharepointIds:{siteId:site,webId:web}},
 ]});
 const {items}=await graph.page(scope,signal);
 assert.equal(items.length,2);
 for(const {id,...row} of items){
   assert.match(id,/^[0-9a-f]{64}$/);
   assert.deepEqual(row,{parent:null,kind:'deleted',version:null,name:null,bytes:0});
 }
});
test('idle, paused and absent scheduled permits produce zero Graph calls',async()=>{
 for(const state of ['idle','paused','stale']){
  const mg=mockGraph();const ack=await inventoryTick({db:async()=>({state}),graph:mg.graph,env,signal});
  assert.equal(ack.state,state);assert.equal(mg.requests.length,0);
 }
});
test('retry-after and expired-bound-delta recovery; a pin HTTP 410 cannot reset the generation',async()=>{
 for(const [options,action,backoff] of [[{graphCode:429,retryAfter:'123'},'retry',123],[{graphCode:410},'resync',60],[{pinCode:410},'retry',60]]) {
  const commands=[];const db=async(...a)=>{commands.push(a);return a[0]==='claim'?{...s,cursor:origin+'token=before',state:'claimed'}:{state:'deferred'};};
  const ack=await inventoryTick({db,graph:mockGraph(options).graph,env,signal});
  assert.equal(ack.state,'deferred');assert.deepEqual(commands.map(a=>a[0]),['claim',action]);
  assert.equal(commands[1][2],'7');assert.equal(commands[1][3].retrySeconds,backoff);
 }
});
test('aborted or unconfirmed publication stays fenced and can be reconciled by its original lease',async()=>{
 const commands=[];const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const db=async(...args)=>{commands.push(args);if(args[0]==='claim')return {...s,state:'claimed'};if(args[0]==='page')throw Error('untrusted secret');return {state:'stale'};};
 const ack=await inventoryTick({db,graph:mockGraph().graph,env,signal,makeLease:()=>id});
 assert.deepEqual(commands.map(a=>a[0]),['claim','page','retry']);assert.ok(commands.every(a=>a[1]===id));
 assert.equal(ack.reason,'inventory_operation_unconfirmed');assert.doesNotMatch(JSON.stringify(ack),/secret/);
 const cancel=new AbortController();cancel.abort();
 const stopped=await inventoryTick({db,graph:{page:async()=>({})},env,signal:cancel.signal,makeLease:()=>id});
 assert.equal(stopped.state,'stopping');
});

test('the ordinary authenticated Intake request is the only inventory transport', async () => {
 const calls=[];
 const db=createInventoryDatabase(async (...args)=>{calls.push(args);return {state:'idle'};});
 const lease='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 await db('claim',lease);
 await db('page',lease,'2',{cursor:'fixture',terminal:false,items:[]});
 await db('retry',lease,'2',{error:'private employee text',retrySeconds:15});
 assert.deepEqual(calls.map(x=>x[0]),['inventory_observe','inventory_observe','inventory_observe']);
 assert.deepEqual(calls[0][1],{observation:{operation:'claim',lease}});
 assert.equal(calls[2][1].observation.error,'source_check_unavailable');
 assert.ok(calls.every(x=>x[2]===35000));
 assert.doesNotMatch(JSON.stringify(calls),/private employee|database_url|sourceKey|intake_admit|scan_commit/);
});

test('disabled, non-Intake, loopback and uncontrolled observers cannot start live Graph reads',async t=>{
 const fetcher=t.mock.method(globalThis,'fetch',async()=>{ throw Error('unexpected network'); });
 const runInventory=async()=>{ throw Error('unexpected control call'); };
 const args={signal,report:()=>{},runInventory};
 await startRootInventory({...args,env:{...live,DMS_HR_INVENTORY_ENABLED:'0'}});
 for(const change of [{AGENT_MODE:'dms_review'},{DMS_FOUR_WORKER_LIVE_ORIGINS:undefined},
   {DMS_FOUR_WORKER_LIVE_ORIGINS:'0'},{DMS_FOUR_WORKER_GRAPH_ORIGIN:'http://localhost:9000'},
   {GRAPH_CLIENT_SECRET:' '}])
   await assert.rejects(startRootInventory({...args,env:{...live,...change}}),/observer_configuration_invalid/);
 await assert.rejects(startRootInventory({env:live,signal,report:()=>{},request:async()=>{}}),/observer_configuration_invalid/);
 assert.equal(fetcher.mock.callCount(),0);
});

test('each observer tick holds one control permit through the final acknowledgement',async t=>{
 const {fetchImpl,requests}=mockGraph({value:[file('test-record')]});
 t.mock.method(globalThis,'fetch',fetchImpl);
 const stopped=new AbortController(),messages=[],events=[];
 let active=false;
 function assertCurrent(){assert.ok(active);events.push('check');}
 const request=async(action,{observation},timeout)=>{
   assert.ok(active);
   assert.equal(action,'inventory_observe');
   assert.equal(timeout,35000);
   events.push(observation.operation);
   if(observation.operation==='claim') return {...s,state:'claimed'};
   assert.equal(observation.operation,'page');
   assert.equal(observation.items.length,1);
   return {state:'committed',terminal:true};
 };
 const runInventory=async step=>{
   active=true;
   try {return await step(request,assertCurrent);}
   finally {active=false;stopped.abort();}
 };
 await startRootInventory({env:live,signal:stopped.signal,runInventory,report:(...args)=>messages.push(args)});
 assert.equal(requests.length,6);
 assert.deepEqual(events,['check','claim',...Array(7).fill('check'),'page']);
 assert.deepEqual(messages,[['dms_intake_root_inventory',{state:'committed',terminal:true,items:1}]]);
});

test('revocation blocks each subsequent OAuth or Graph dispatch and the database acknowledgement',async()=>{
 for(let stopAt=0;stopAt<=7;stopAt++){
   const {graph,requests}=mockGraph();
   const calls=[];
   let checks=0;
   const assertCurrent=()=>{if(checks++>=stopAt)throw Error('permit lost');};
   const db=async op=>{calls.push(op);return {...s,state:'claimed'};};
   await assert.rejects(inventoryTick({db,graph,env:hr,signal,assertCurrent}),/permit lost/);
   assert.equal(requests.length,Math.max(0,stopAt-1));
   assert.deepEqual(calls,stopAt===0?[]:['claim']);
 }
});

test('an explicit negative permit stops the tick before claim, network or publication',async()=>{
 for(let stopAt=0;stopAt<=7;stopAt++){
   const {graph,requests}=mockGraph();
   const calls=[];
   let checks=0;
   const db=async op=>{calls.push(op);return {...s,state:'claimed'};};
   await assert.rejects(inventoryTick({db,graph,env:hr,signal,assertCurrent:()=>checks++!==stopAt}),
     /inventory_permit_expired/);
   assert.equal(requests.length,Math.max(0,stopAt-1));
   assert.deepEqual(calls,stopAt===0?[]:['claim']);
 }
});

test('a mismatched durable cursor is rejected before OAuth or any folder reads',async()=>{
 for(const cursor of [origin.replace('/root/','/sibling/')+'token=before',origin+'token=latest',undefined]){
   const {graph,requests}=mockGraph();
   const calls=[];
   const db=async op=>{calls.push(op);return {...s,cursor,state:'claimed'};};
   assert.deepEqual(await inventoryTick({db,graph,env:hr,signal}),
     {state:'deferred',reason:'bound_delta_cursor_invalid'});
   assert.deepEqual(calls,['claim','retry']);
   assert.equal(requests.length,0);
 }
});

test('new folder and changed version survive a lost page response and a fresh observer process',async()=>{
 const hash=value=>createHash('sha256').update(value).digest('hex');
 const start=origin+'token=opening',next=origin+'$skiptoken=next',end=origin+'token=updated';
 const folder={id:'new-folder',name:'private-folder',folder:{},parentReference:{driveId:'drive',id:'root'}};
 const child={...file('changed'),parentReference:{driveId:'drive',id:folder.id},cTag:'new-bytes'};
 for(const lostAfterCommit of [false,true]){
   const rows=new Map(),reads=[];
   let revision='7',cursor=start,lose=true;
   const db=async(op,lease,expected,page)=>{
     if(op==='claim')return {...s,state:'claimed',cursor,revision};
     if(op==='retry')return {state:expected===revision?'deferred':'stale'};
     assert.equal(op,'page');
     assert.equal(expected,revision);
     if(lose && !lostAfterCommit){lose=false;throw Error('connection interrupted');}
     for(const item of page.items)rows.set(item.id,item);
     cursor=page.cursor;
     revision=String(Number(revision)+1);
     if(lose){lose=false;throw Error('acknowledgement lost');}
     return {state:'committed',terminal:page.terminal};
   };
   async function tick(){
     const {fetchImpl}=mockGraph(cursor===start?{value:[folder,file('changed')],next,final:null}:
       {value:[{...child,cTag:'superseded'},child,{id:'removed',deleted:{}}],final:end});
     const graph=makeInventoryGraph(hr,{fetchImpl:(url,init)=>{
       if(url.startsWith(origin))reads.push(url);
       return fetchImpl(url,init);
     }});
     return inventoryTick({db,graph,env:hr,signal,assertCurrent:()=>true});
   }
   assert.deepEqual(await tick(),{state:'deferred',reason:'inventory_operation_unconfirmed'});
   assert.equal(cursor,lostAfterCommit?next:start);
   if(!lostAfterCommit)assert.deepEqual(await tick(),{state:'committed',terminal:false,items:2});
   assert.deepEqual(await tick(),{state:'committed',terminal:true,items:2});
   assert.deepEqual(reads,lostAfterCommit?[start,next]:[start,start,next]);
   assert.equal(cursor,end);
   assert.equal(revision,'9');
   assert.equal(rows.size,3);
   assert.equal(rows.get(hash(folder.id)).parent,hash('root'));
   assert.equal(rows.get(hash(child.id)).parent,hash(folder.id));
   assert.equal(rows.get(hash(child.id)).version,hash('c:new-bytes'));
   assert.equal(rows.get(hash('removed')).kind,'deleted');
   assert.doesNotMatch(JSON.stringify([...rows.values()]),/private|changed|new-folder|new-bytes/);
 }
});

test('expired continuation reopens only the registered root after the resync lease commits',async()=>{
 const expired=origin+'$skiptoken=expired',final=origin+'token=recovered';
 let cursor=expired,revision='7';
 const reads=[],operations=[];
 const db=async(op,lease,expected,page)=>{
   operations.push(op);
   if(op==='claim')return {...s,state:'claimed',cursor,revision};
   assert.equal(expected,revision);
   revision=String(Number(revision)+1);
   if(op==='resync'){
     assert.equal(page.error,'graph_http_410');
     cursor=null;
     return {state:'deferred'};
   }
   assert.equal(op,'page');
   cursor=page.cursor;
   return {state:'committed',terminal:page.terminal};
 };
 for(const options of [{graphCode:410},{value:[file('recovered')],final}]){
   const {fetchImpl}=mockGraph(options);
   const graph=makeInventoryGraph(hr,{fetchImpl:(url,init)=>{
     if(url.includes('/delta'))reads.push(url);
     return fetchImpl(url,init);
   }});
   await inventoryTick({db,graph,env:hr,signal});
 }
 assert.deepEqual(operations,['claim','resync','claim','page']);
 assert.equal(reads.length,2);
 assert.equal(reads[0],expired);
 assert.ok(reads[1].startsWith(origin+'$select='));
 assert.doesNotMatch(reads[1],/token|latest/i);
 assert.equal(cursor,final);
});

test('a paused control or a missing dispatch guard produces no Graph or gateway traffic',async t=>{
 const fetcher=t.mock.method(globalThis,'fetch',async()=>{ throw Error('unexpected network'); });
 for(const paused of [true,false]){
   const stop=new AbortController(),messages=[],calls=[];
   const runInventory=async step=>{
     try {return paused?{state:'paused'}:await step(async(...args)=>{calls.push(args);});}
     finally {stop.abort();}
   };
   await startRootInventory({env:live,signal:stop.signal,runInventory,report:(...args)=>messages.push(args)});
   assert.deepEqual(calls,[]);
   assert.deepEqual(messages,[]);
 }
 assert.equal(fetcher.mock.callCount(),0);
});

test('a changed registration during Graph paging cannot publish or dispatch under an earlier pin', async () => {
 const effective = { ...hr };
 const calls = [];
 const {fetchImpl, requests} = mockGraph();
 const graph = makeInventoryGraph(effective, { fetchImpl: async (...args) => {
   const reply = await fetchImpl(...args);
   if (requests.length===2) effective.GRAPH_SOURCE_FOLDER_ID='outside';
   return reply;
 }});
 const db = async op => {
   calls.push(op);
   return op==='claim' ? {...s,state:'claimed'} : {state:'committed'};
 };
 const result = await inventoryTick({db,graph,env:effective,signal});
 assert.deepEqual(calls,['claim','retry']);
 assert.equal(result.reason,'source_binding_mismatch');
 assert.equal(requests.length,2);
});

test('observation cursors cannot request file content, omit token boundaries or query sibling scopes', () => {
 for(const query of ['$select=id,@microsoft.graph.downloadUrl&token=a',
   'token=a%00', 'token=a?query=b', 'token=a&$select=id%2Fcontent', 'token=%27latest%27'])
   assert.throws(()=>scopedCursor(origin+query,scope),/bound_delta_cursor_invalid/);
});

test('an unconfirmed observer retry preserves the safe Graph cause without leaking transport details', async () => {
 const db = async operation => {
   if (operation === 'claim') return {...s,state:'claimed'};
   throw Error('private gateway details');
 };
 const {graph} = mockGraph({pinCode:403});
 const result = await inventoryTick({db,graph,env:hr,signal});
 assert.deepEqual(result,{state:'unavailable',operation:'retry',reason:'graph_pin_http_403'});
 const denied = await inventoryTick({db:()=>db('denied'),graph,env:hr,signal});
 assert.deepEqual(denied,{state:'unavailable',operation:'claim',reason:'inventory_operation_unconfirmed'});
});

test('an expired Entra credential defers observation without requesting Graph or exposing the response', async () => {
 for (const [status,error_codes,reason,seconds,retry] of [
   [401,[7000222],'entra_client_secret_expired',300],
   [400,[7000215],'entra_client_secret_invalid',300],
   [401,[7000222],'entra_client_secret_expired',600,'600'],
   [401,[9999999],'entra_http_401',60],
   [401,[7000222,7000215],'entra_http_401',60],
   [401,['7000222'],'entra_http_401',60],
   [403,[7000222],'entra_http_403',60],
 ]) {
   const requests=[], calls=[];
   const graph=makeInventoryGraph(hr,{fetchImpl:async url=>{
     requests.push(url);
     return Response.json({error_codes,error_description:'sensitive text AADSTS7000222'},
       {status,headers:retry?{'Retry-After':retry}:{}});
   }});
   const db=async (operation,lease,revision,page)=>{
     calls.push({operation,page});
     return operation==='claim'?{...s,state:'claimed'}:{state:'deferred'};
   };
   const result=await inventoryTick({db,graph,env:hr,signal});
   assert.deepEqual(result,{state:'deferred',reason});
   assert.equal(requests.length,1);
   assert.ok(requests[0].startsWith('https://login.microsoftonline.com/'));
   assert.deepEqual(calls[1],{operation:'retry',page:{error:reason,retrySeconds:seconds}});
   assert.doesNotMatch(JSON.stringify({result,calls}),/sensitive text|AADSTS/);
 }
});
