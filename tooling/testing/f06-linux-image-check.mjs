// CI-only synthetic acceptance of ONE freshly built production image. Import is inert.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {fileURLToPath} from 'node:url';

export const BASE='node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d';
export const NATIVE='tests/remediation/f06/linux-native-paths.cjs';
export const NATIVE_SHA='1dca1e02c76b5b8f597b2d6b640eec68bf4c7179c83a8ffe9f702c56380c36c9';
// Historical Windows bytes stay historical. CI pins canonical public LF bytes.
export const HISTORICAL_RAW_IMPACT={
 'Dockerfile':'643e766a1d8b316170e652c3ba836e0f41f5a3052ca8cd438c8c877bfe78a139',
 '.dockerignore':'e53ad6daae8b613821271bf2de1648b150ba830d68609ebc386d63937ac6d11f',
 'package.json':'5ea0952f44bc9e783686657cfd4248737bc509e4436cf69f82d11fee6fa45df2',
 'package-lock.json':'4e6594e73eeb43dd22d1376397bc564d731d51fdc695fd684438560571bea6f5',
 'vendor/braces-3.0.3-algt-depth-1.tgz':'1d495e2aa88c0aa95579657195da65eb5be1467f65eb2da5f549a05416430033',
 'vendor/braces/PROVENANCE.json':'d421092e603eba28cec24ed3848b9f0a1bc787f5e49dc3b2e0b5d9d3d0d1ca39',
 'tooling/security/dependency-gate.cjs':'0990811db241c372d72ac9694ae092e8da21288e263c1f19f87307fcbf6451b2',
 'src/server/branding-image.ts':'9b080415baa8622259ef63e448f9a00cc3cd654ec90100fabcd9358445a35552',
 'src/lib/branding/constants.ts':'824e01d0084f29ef3bfbfdf4f368d2ef87235658805674d601379187e66910da',
 'src/lib/dms/file-content-extractor.ts':'631ddc97ee79f55e3e8552320c451d29e5aa12ca9a492040e9656eb1adf8884a',
 'src/lib/dms/pdf-to-images.ts':'5b0f48a1456ebd20d6a1d1908d2a5bd3d7047e810903822b40e8b0cb8ed7252c',
 'src/lib/logger.ts':'5a1fa2bf2853bec9780c15ce2dad3574bf08b62054e1721d70b0f9c97245a065'
};
// Historical F06 evidence remains unchanged; this map pins the reviewed integration.
export const IMPACT={...HISTORICAL_RAW_IMPACT,
 'tooling/security/verify-vendor-patches.cjs':'40aedab3cfb75fc56493e39f84dbbc8c203a6f226ee055f2524e9d0b7242e8f5',
 'tooling/security/dependency-gate.cjs':'3b42385cefb29af308b11c5cdf1f1a9977bc73d54e854f22bb943935e09f7738',
 'vendor/PATCH-MANIFEST.json':'17827374ccd33b2c3c4261ca6f9493a5299c094d097a7b0dfbc4ef49c8d51304',
 'vendor/sprintf-js-artifact.json':'1eea80a9b3117f87d0b4b5fed26e529d3539ec977a9614c94554bf6f19c7b678',
 'vendor/braces-artifact.json':'8219a0badc659d073d61de4d98fe7a5527e6e5cc2119b9f4c6a6e994a954a78a',
 'vendor/braces/PROVENANCE.json':'59dc07d3b7e125692206b9dbbc9f636544cc9a3e6e7df83227eac698c4c459ce',
 'vendor/sprintf-js-1.0.3-algt.1.tgz':'06a933e90dfbbcc5d80d90f377efb333d48e1025626276c48a20b2ee0b77cc5f',
 'vendor/braces-3.0.3-algt-integrated-2.tgz':'3b42ddbff088317a60e6f10e14f907fff6cb7db5b14d9204cf63534d573339ee',
 // Reviewed F07 delta: one pinned saxes parser dependency and one runtime
 // parser file, with the worker's universal secret-safe logging seam.
 // Reviewed mobile offline prebuild: admit/copy only its build-time script.
 // Runtime tooling, native paths, trust roots and dependency graph stay pinned.
 'Dockerfile':'51daf9d1dbaae40ccabaa8c890fd30f2166507b74dcafb3342a0db48acc44b68',
 '.dockerignore':'4bd70c8da95b0898225de70f825e5f5b96908732c19d71c604967fe82889da8e',
 // Preserve the approved local UI stylesheet in the build, not the runtime tree.
 'vendor/shadcn/tailwind.css':'146941ac3ff65496fdf1cb306e697255328e4dadc7c105d66e36bb031b00f6d6',
 // Reviewed registry fixes for cross-spawn and DOMPurify preserve the
 // exact resolved package versions and integrity checks.
 'package.json':'e879f2514e8012ead5bcbe14d2b4b5ce71077c49af739e89c674b92f463f1007',
 'package-lock.json':'2eabcd40aef34997f31001bb5500576696f1f921d29d34fd6242732fece804fb',
 'src/lib/branding/constants.ts':'70a0e8005ce9b8ec76334643b8a345a2908944169252b2fcd59db33f41236e14',
 // Reviewed Arabic OCR successor; preserve historical F06 hashes above.
 // Strict 16-page worker rendering, complete Office/text evidence and bounded intake validation.
 'src/lib/dms/file-content-extractor.ts':'9a5c859a5ea4c956b50065360166c2977355682fe34db65ce8d894f0b8d3d559',
 'src/lib/performance/trace.ts':'37e2ba32ae0a94f50b057a12e8bd7d03d482e741f1afa914d58673fcb3865ef6',
 'src/lib/dms/pdf-to-images.ts':'23f75b1dc073c79d84ef16fff590a84e483c5a19949bb04a9d0172f42a7c0f72',
 'src/lib/dms/pdf-text-quality.ts':'82c743f7785ab87c9a839044f46765d531bebbb75b3167fb10b8606d7438f737',
 'src/lib/logger.ts':'e7d552f81142e3bf6449694b8c14293c4353c0564e2f6c3697824e50a5226067',
 'src/lib/log-context.ts':'8b90e656f51f09d1342febe516ecce239a5f2b3f208da549962cdfd8b464f803',
 'tooling/dms/validate-intake.cjs':'1009a3b13975b84c5199dc84c3f0f2e1feb26e6931460c05ba1f2857c4d026e2'
};
// Reviewed npm 10.9.9 graph with the patched ExcelJS archive reader (unzipper 0.12.5).
export const LOCK_GRAPH_SHA='c87176054daa9df745b695d05b8d41adfcb8633b42cb4fd8d81cc87b81acc40d';
export const TRUST_ROOTS=['/etc/ssl/certs','/usr/local/share/ca-certificates','/etc/ca-certificates.conf','/usr/local/etc/npmrc','/etc/npmrc','/root/.npmrc','/home/node/.npmrc','/root/.npm','/home/node/.npm'];
// F07 ships exactly one reviewed parser subprocess, not the developer tooling
// tree. Keep strict runtime layout/hash checks and all original trust gates.
export function parserRuntimeGuard(expectedHash){
 assert.match(expectedHash,/^[a-f0-9]{64}$/);
 return `{
  for(const [dir,children] of [['/app/tooling',['dms']],['/app/tooling/dms',['validate-intake.cjs']]]){
   const stat=fs.lstatSync(dir);assert.ok(stat.isDirectory()&&!stat.isSymbolicLink());assert.deepEqual(fs.readdirSync(dir).sort(),children);
  }
  const parser='/app/tooling/dms/validate-intake.cjs',stat=fs.lstatSync(parser);assert.ok(stat.isFile()&&!stat.isSymbolicLink());assert.equal(hash(fs.readFileSync(parser)),'${expectedHash}');
 }`;
}
const sha=b=>createHash('sha256').update(b).digest('hex');
const digestPattern=/^sha256:[a-f0-9]{64}$/;
export function uncertainDockerOutcome(r){return !r.cliEnded||Boolean(r.reason||r.error||r.signal);}
export function validateNativeTap(text){
 for(const [key,n]of Object.entries({tests:11,suites:0,pass:11,fail:0,cancelled:0,skipped:0,todo:0})){const m=[...text.matchAll(new RegExp('^# '+key+' (\\d+)\\r?$','gm'))];assert.equal(m.length,1,'Exactly one native summary '+key);assert.equal(Number(m[0][1]),n);}
 assert.equal((text.match(/^ok \d+ - /gm)||[]).length,11);assert.equal((text.match(/^1\.\.11\r?$/gm)||[]).length,1);assert.doesNotMatch(text,/^not ok\b|^ok[^\r\n]*#[ \t]*(?:SKIP|TODO)\b/im);
 return{tests:11,pass:11,fail:0,cancelled:0,skipped:0,todo:0};
}
export function validateImage(v){
 assert.match(v?.Id||'',digestPattern);assert.equal(v.Os,'linux');assert.equal(v.Architecture,'amd64');assert.equal(v.Config?.User,'node');assert.deepEqual(v.Config.Cmd,['node','node_modules/next/dist/bin/next','start']);assert.equal(Object.keys(v.Config.Volumes||{}).length,0);
 for(const e of v.Config.Env||[])assert.doesNotMatch(e,/^(?:NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|NPM_CONFIG_CA|NPM_CONFIG_CAFILE|NPM_CONFIG_STRICT_SSL|npm_config_ca|npm_config_cafile|npm_config_strict_ssl)=/);
 return v.Id;
}
export function validateOwnership(v,ref,owner){assert.equal(v.Id,ref.id);assert.equal(v.Image,ref.image);assert.equal(v.Config.Image,ref.image);assert.equal(v.Name,'/'+ref.name);assert.equal(v.Config.Labels?.['algt.f06.ci-owner'],owner);return v;}
export function validateBaseLineage(base,runtime){for(const v of [base,runtime]){assert.equal(v.RootFS?.Type,'layers');assert.ok(Array.isArray(v.RootFS.Layers)&&v.RootFS.Layers.length);for(const h of v.RootFS.Layers)assert.match(h,digestPattern);}assert.deepEqual(runtime.RootFS.Layers.slice(0,base.RootFS.Layers.length),base.RootFS.Layers,'Runtime must inherit exact pinned base layer prefix');}
export function validateTrust(base,runtime){
 for(const x of [base,runtime]){assert.equal(x.node,'v22.23.4');assert.equal(x.platform,'linux');assert.deepEqual(x.roots,TRUST_ROOTS);assert.ok(x.files&&typeof x.files==='object'&&!Array.isArray(x.files));for(const root of TRUST_ROOTS)assert.ok(Object.hasOwn(x.files,root),'Explicit trust root inventory missing');for(const [p,v]of Object.entries(x.files)){assert.ok(TRUST_ROOTS.some(r=>p===r||p.startsWith(r+'/')));assert.ok(['absent','directory','file','symlink'].includes(v.kind));if(v.kind==='absent')assert.deepEqual(v,{kind:'absent'});if(v.kind==='directory')assert.deepEqual(v,{kind:'directory'});if(v.kind==='file'){assert.deepEqual(Object.keys(v).sort(),['kind','sha256']);assert.match(v.sha256||'',/^[a-f0-9]{64}$/);}if(v.kind==='symlink'){assert.deepEqual(Object.keys(v).sort(),['kind','link','sha256']);assert.equal(typeof v.link,'string');assert.match(v.sha256||'',/^[a-f0-9]{64}$/);}for(const parent of TRUST_ROOTS)if(x.files[parent]?.kind==='absent')assert.ok(p===parent||!p.startsWith(parent+'/'),'Contradictory absent root');}}
 assert.deepEqual(runtime,base,'Fresh runtime trust/configuration inventory differs from pinned base');
}
export function nativeArguments(root,verification){return['--network','none','--read-only','--user','1000','--tmpfs','/tmp:rw,noexec,nosuid,size=128m','--mount','type=bind,src='+root+'/src,dst=/app/src,readonly','--mount','type=bind,src='+verification+',dst=/app/verification,readonly','--entrypoint','node'];}
const trustProbe=String.raw`const fs=require('fs'),path=require('path'),crypto=require('crypto');const roots=${JSON.stringify(TRUST_ROOTS)},files={};let count=0;function visit(p,depth=0){if(++count>20000||depth>32)throw Error('Bounded trust inventory exceeded');let s;try{s=fs.lstatSync(p);}catch(e){if(e.code!=='ENOENT')throw e;files[p]={kind:'absent'};return;}if(s.isDirectory()){files[p]={kind:'directory'};for(const n of fs.readdirSync(p).sort())visit(path.join(p,n),depth+1);return;}if(!s.isFile()&&!s.isSymbolicLink())throw Error('Unexpected trust file type');const t=fs.statSync(p);if(!t.isFile()||t.size>4*1024**2)throw Error('Trust leaf must be bounded regular file');const h=crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');files[p]=s.isSymbolicLink()?{kind:'symlink',link:fs.readlinkSync(p),sha256:h}:{kind:'file',sha256:h};}for(const r of roots)visit(r);console.log(JSON.stringify({node:process.version,platform:process.platform,roots,files}));`;
export function runtimeProbe(provenance,sprintfFiles,parserHash){
 return String.raw`
const fs=require('fs'),crypto=require('crypto'),path=require('path'),cp=require('child_process'),assert=require('assert/strict');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex'),expected=${JSON.stringify(provenance)},sprintfFiles=${JSON.stringify(sprintfFiles)};
assert.equal(process.version,'v22.23.4');assert.equal(process.platform,'linux');assert.equal(process.arch,'x64');assert.ok(process.report.getReport().header.glibcVersionRuntime);
assert.equal(cp.execFileSync('/usr/local/bin/npm',['--version'],{encoding:'utf8',timeout:10000}).trim(),'10.9.9');
for(const p of ['/run/secrets/f06-inspection-root.pem','/app/verification','/app/verification-output','/app/.security-evidence','/app/tests','/app/vendor','/tmp/f06-npm-cache']){try{fs.lstatSync(p);throw Error('Unexpected verification/secret path');}catch(e){if(e.code!=='ENOENT')throw e;}}
${parserRuntimeGuard(parserHash)}
assert.ok(!process.env.NODE_EXTRA_CA_CERTS&&!process.env.NODE_TLS_REJECT_UNAUTHORIZED);
assert.equal(Object.keys(expected.patchedFiles).length,11);
for(const[p,h]of Object.entries(expected.patchedFiles)){const f=path.join('/app/node_modules/braces',p);for(let q=f;q!=='/';q=path.dirname(q))assert.ok(!fs.lstatSync(q).isSymbolicLink());assert.ok(fs.lstatSync(f).isFile());assert.equal(hash(fs.readFileSync(f)),h);}
assert.equal(Object.keys(sprintfFiles).length,3);
for(const[p,h]of Object.entries(sprintfFiles)){const f=path.join('/app/node_modules/sprintf-js',p);for(let q=f;q!=='/';q=path.dirname(q))assert.ok(!fs.lstatSync(q).isSymbolicLink());assert.ok(fs.lstatSync(f).isFile());assert.equal(hash(fs.readFileSync(f)),h);}
const {sprintf}=require('/app/node_modules/sprintf-js');for(const f of ['e','f','g'])assert.equal(sprintf('%.1000000000'+f,1.25),sprintf('%.100'+f,1.25));
const childOptions={env:{NODE_ENV:'production'},timeout:10000,maxBuffer:128,encoding:'utf8'};
const {jsPDF}=require('/app/node_modules/jspdf'),pdf=new jsPDF({compress:false});pdf.text('F07 synthetic image parser verification',10,20);
assert.equal(cp.execFileSync(process.execPath,['--max-old-space-size=384','/app/tooling/dms/validate-intake.cjs','application/pdf'],{...childOptions,input:Buffer.from(pdf.output('arraybuffer'))}),'F07_FORMAT_VALID\n');
const XLSX=require('/app/node_modules/xlsx'),book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['F07 synthetic',7]]),'Synthetic');
assert.equal(cp.execFileSync(process.execPath,['--max-old-space-size=384','/app/tooling/dms/validate-intake.cjs','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],{...childOptions,input:XLSX.write(book,{type:'buffer',bookType:'xlsx'})}),'F07_FORMAT_VALID\n');
const invalid=cp.spawnSync(process.execPath,['--max-old-space-size=384','/app/tooling/dms/validate-intake.cjs','application/pdf'],{...childOptions,input:Buffer.from('%PDF-not-a-document')});
assert.equal(invalid.status,1);assert.notEqual(invalid.stdout,'F07_FORMAT_VALID\n');
const buildId=fs.readFileSync('/app/.next/BUILD_ID','utf8').trim();assert.ok(buildId);
console.log(JSON.stringify({node:process.version,npm:'10.9.9',platform:process.platform,arch:process.arch,glibc:process.report.getReport().header.glibcVersionRuntime,buildId,buildManifestSha256:hash(fs.readFileSync('/app/.next/build-manifest.json')),lockSha256:hash(fs.readFileSync('/app/package-lock.json')),bracesFiles:11,sprintfFiles:3,documentParser:{sha256:${JSON.stringify(parserHash)},formats:['pdf','xlsx'],malformedRejected:true}}));
`;
}

async function main(){
 assert.equal(process.platform,'linux');assert.equal(process.version,'v22.23.4');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REPOSITORY,'sameerfahmi1979-maker/ERP');assert.equal(process.env.ALGT_F06_CI_IMAGE_CHECK,'1');
 const candidate=process.env.F06_CANDIDATE_SHA,event=process.env.GITHUB_SHA;assert.match(candidate||'',/^[a-f0-9]{40}$/);assert.match(event||'',/^[a-f0-9]{40}$/);assert.match(process.env.GITHUB_RUN_ID||'',/^\d+$/);assert.match(process.env.GITHUB_RUN_ATTEMPT||'',/^\d+$/);
 for(const k of ['NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED','NPM_CONFIG_CA','NPM_CONFIG_CAFILE','NPM_CONFIG_STRICT_SSL','npm_config_ca','npm_config_cafile','npm_config_strict_ssl','DOCKER_HOST','DOCKER_CONTEXT'])assert.equal(process.env[k],undefined,'No CI trust/daemon overrides');
 const root=fs.realpathSync(process.cwd());assert.equal(root,fs.realpathSync(process.env.GITHUB_WORKSPACE));assert.ok(!root.includes(','));
 const out=path.join(root,'.f06-linux-image-evidence');assert.ok(!fs.existsSync(out),'Never overwrite an earlier CI image attempt');fs.mkdirSync(out,{mode:0o755});
 const owner=process.env.GITHUB_RUN_ID+'-'+process.env.GITHUB_RUN_ATTEMPT,refs=[],closedRefs=[],commands=[],uncertainDockerCommands=[];let seq=0,receipt={state:'RUNNING_NOT_ACCEPTED',candidateHead:candidate,eventSha:event,owner,oldInspectionCaEvidence:'HISTORICAL_ONLY_UNCHANGED_DEPENDENCY_AND_CA_HANDLING_SCOPE',newImageAllLayerCertificateScan:false,retained:refs};
 const write=(name,value)=>{const fd=fs.openSync(path.join(out,name),'wx',0o644);try{fs.writeSync(fd,typeof value==='string'?value:JSON.stringify(value,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
 const ordinary=p=>{const s=fs.lstatSync(p);assert.ok(s.isFile()&&!s.isSymbolicLink());assert.ok(s.size<=64*1024**2);return fs.readFileSync(p);};
 async function run(exe,args,{input=null,timeout=30000,max=4*1024**2,allowFailure=false}={}){
  const id=String(++seq).padStart(3,'0'),intent={id,exe,args,stdinSha256:input===null?null:sha(input),timeout,at:new Date().toISOString()};write(id+'-intent.json',intent);
  const r=await new Promise(resolve=>{let reason=null,total=0,done=false,ended=false;const a=[],b=[];const child=spawn(exe,args,{cwd:root,env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:[input===null?'ignore':'pipe','pipe','pipe']});const finish=(code,signal,error)=>{if(done)return;done=true;clearTimeout(timer);clearTimeout(grace);child.stdout.destroy();child.stderr.destroy();child.stdin?.destroy();child.unref();resolve({code,signal,error,reason,pid:child.pid??null,cliEnded:ended,stdout:Buffer.concat(a).toString(),stderr:Buffer.concat(b).toString()});};let grace;const stop=why=>{if(reason)return;reason=why;child.kill('SIGKILL');grace=setTimeout(()=>finish(null,null,'CLI_END_UNKNOWN'),5000);};const timer=setTimeout(()=>stop('CLI_TIMEOUT'),timeout);for(const[stream,chunks]of[[child.stdout,a],[child.stderr,b]])stream.on('data',c=>{total+=c.length;if(total>max)stop('OUTPUT_BOUND');else chunks.push(c);});child.on('error',e=>finish(null,null,e.code));child.on('close',(code,signal)=>{ended=true;finish(code,signal,null);});if(input!==null)child.stdin.end(input);child.stdin?.on('error',()=>{});});
  if(exe==='docker'&&uncertainDockerOutcome(r))uncertainDockerCommands.push({id,pid:r.pid,cliEnded:r.cliEnded,reason:r.reason,error:r.error,signal:r.signal});
  write(id+'-outcome.json',{...r,stdout:undefined,stderr:undefined,stdoutSha256:sha(r.stdout),stderrSha256:sha(r.stderr)});write(id+'-stdout.log',r.stdout);write(id+'-stderr.log',r.stderr);commands.push({id,code:r.code,reason:r.reason,cliEnded:r.cliEnded});
  if(!allowFailure)assert.ok(r.cliEnded&&r.code===0&&!r.signal&&!r.error&&!r.reason,'Known successful bounded command required: '+id);return r;
 }
 const docker=(args,opts)=>run('docker',['--host','unix:///var/run/docker.sock',...args],opts);
 const inspect=async id=>{const v=JSON.parse((await docker(['container','inspect',id])).stdout);assert.equal(v.length,1);return v[0];};
 async function absent(name){const r=await docker(['container','inspect',name],{allowFailure:true});assert.ok(r.cliEnded&&r.code===1&&!r.reason&&!r.signal&&!r.error&&/No such (?:object|container)/i.test(r.stderr),'Reserved CI name must be absent');}
 async function create(image,label,args,tail){const name='algt-f06-'+owner+'-'+label;await absent(name);const ref={name,image,id:null};refs.push(ref);write('reference-'+label+'.json',ref);const r=await docker(['container','create','--name',name,'--restart','no','--label','algt.f06.ci-owner='+owner,...args,image,...tail]);assert.match(r.stdout.trim(),/^[a-f0-9]{64}$/);ref.id=r.stdout.trim();validateOwnership(await inspect(ref.id),ref,owner);return ref;}
 async function close(ref){const v=validateOwnership(await inspect(ref.id||ref.name),{...ref,id:ref.id||(await inspect(ref.name)).Id},owner);ref.id=v.Id;if(v.State.Running){await docker(['container','stop','--time','10',ref.id],{timeout:20000});}const ended=validateOwnership(await inspect(ref.id),ref,owner);assert.equal(ended.State.Running,false);assert.ok(['created','exited'].includes(ended.State.Status));await docker(['container','rm',ref.id]);await absent(ref.name);refs.splice(refs.indexOf(ref),1);closedRefs.push({...ref,endedState:ended.State.Status,absent:true});write('closed-'+ref.name+'.json',closedRefs.at(-1));return ended.State;}
 async function probe(image,label,script){const ref=await create(image,label,['--network','none','--read-only','--user','0','--tmpfs','/tmp:rw,noexec,nosuid,size=64m','--entrypoint','node','-i'],['-']);const r=await docker(['container','start','--attach','--interactive',ref.id],{input:script,timeout:60000});const v=validateOwnership(await inspect(ref.id),ref,owner);assert.equal(v.State.Running,false);assert.equal(v.State.ExitCode,0);assert.equal(v.State.OOMKilled,false);await close(ref);return JSON.parse(r.stdout);}
 async function image(id){const v=JSON.parse((await docker(['image','inspect',id])).stdout);assert.equal(v.length,1);assert.match(v[0].Id,digestPattern);assert.equal(v[0].Os,'linux');assert.equal(v[0].Architecture,'amd64');return v[0];}
 const sourceManifest=()=>{const names=['tests/remediation/f06/node-security-runtime.test.cjs','vendor/shadcn/tailwind.css','.github/workflows/engineering.yml','.gitattributes','tests/remediation/f06/linux-image-check.test.mjs','Dockerfile','.dockerignore','package.json','package-lock.json','next.config.ts','tsconfig.json','tsconfig.shipping.json','postcss.config.mjs','vendor/braces-3.0.3-algt-depth-1.tgz','vendor/braces-3.0.3-algt-integrated-2.tgz','vendor/sprintf-js-1.0.3-algt.1.tgz','vendor/braces-artifact.json','vendor/sprintf-js-artifact.json','vendor/PATCH-MANIFEST.json','tooling/security/verify-vendor-patches.cjs',NATIVE,'tooling/testing/f06-linux-image-check.mjs','tooling/dms/validate-intake.cjs','tooling/release/build-inputs.cjs','vendor/braces/PROVENANCE.json','tooling/security/dependency-gate.cjs'];const walk=p=>{const s=fs.lstatSync(path.join(root,p));assert.ok(!s.isSymbolicLink());if(s.isDirectory())for(const n of fs.readdirSync(path.join(root,p)).sort())walk(p+'/'+n);else names.push(p);};walk('src');walk('public');return Object.fromEntries([...new Set(names)].sort().map(p=>[p,sha(ordinary(path.join(root,p)))]));};
 const request=(p,method='GET')=>new Promise((resolve,reject)=>{let done=false;const req=http.request({hostname:'127.0.0.1',port:16401,path:p,method},res=>{let size=0;const chunks=[];res.on('data',b=>{size+=b.length;if(size>4*1024**2)req.destroy(Error('HTTP body bound'));else chunks.push(b);});res.on('end',()=>{done=true;clearTimeout(timer);resolve({status:res.statusCode,location:res.headers.location||null,body:Buffer.concat(chunks)});});res.on('error',reject);});const timer=setTimeout(()=>req.destroy(Error('Absolute HTTP deadline')),5000);req.on('error',e=>{if(!done){clearTimeout(timer);reject(e);}});req.end();});
 try{
  write('intent.json',receipt);const checkout=(await run('git',['rev-parse','HEAD'])).stdout.trim();assert.equal(checkout,candidate);assert.equal((await run('git',['diff','--name-only','HEAD'])).stdout.trim(),'');receipt.actualCheckout=checkout;
  const manifest=sourceManifest();for(const[p,h]of Object.entries(IMPACT))assert.equal(manifest[p],h,'Canonical public dependency/native impact input drift: '+p);assert.equal(sha(JSON.stringify(JSON.parse(ordinary(path.join(root,'package-lock.json'))))),LOCK_GRAPH_SHA);assert.equal(manifest[NATIVE],NATIVE_SHA);write('source-manifest.json',{candidateHead:candidate,eventSha:event,actualCheckout:checkout,files:manifest});receipt.sourceManifestSha256=sha(fs.readFileSync(path.join(out,'source-manifest.json')));receipt.impactInputs={historicalRaw:HISTORICAL_RAW_IMPACT,canonicalPublic:IMPACT,semanticLockGraphSha256:LOCK_GRAPH_SHA,equivalence:'REVIEWED_F06_PERF_DEPENDENCY_COMPOSITION; FRESH_NATIVE_TESTS_NOT_OLD_BUILD_REUSE'};
  const logFile=path.join(process.env.RUNNER_TEMP,'f06-production-build.log'),buildLog=ordinary(logFile).toString();assert.ok(buildLog.length&&buildLog.length<=16*1024**2);assert.doesNotMatch(buildLog,/Trying to install package .* using npm|Trying to download |This install script will now attempt to work around|Downloading swc package/i);write('production-build.log',buildLog);receipt.buildLogSha256=sha(buildLog);
  const production=await image('algt-f02-ci'),imageId=validateImage(production),base=await image(BASE);validateBaseLineage(base,production);assert.equal(production.Config.Labels?.['org.opencontainers.image.revision'],candidate);assert.equal(production.Config.Labels?.['algt.f06.ci-owner'],owner);write('image-inspect.json',production);write('base-inspect.json',base);receipt.imageId=imageId;receipt.baseImageId=base.Id;receipt.baseLayerPrefixVerified=true;
  const trustBase=await probe(base.Id,'base-trust',trustProbe),trustRuntime=await probe(imageId,'runtime-trust',trustProbe);write('base-trust.json',trustBase);write('runtime-trust.json',trustRuntime);validateTrust(trustBase,trustRuntime);receipt.trustBaselineEqual=true;
  const provenance=JSON.parse(ordinary(path.join(root,'vendor/braces/PROVENANCE.json')));const runtime=await probe(imageId,'runtime-proof',runtimeProbe(provenance,Object.fromEntries(Object.entries(JSON.parse(ordinary(path.join(root,'vendor/PATCH-MANIFEST.json'))).patchedFiles).map(([p,h])=>[p.replace('vendor/sprintf-js/',''),h])),IMPACT['tooling/dms/validate-intake.cjs']));assert.equal(runtime.lockSha256,IMPACT['package-lock.json']);assert.equal(runtime.bracesFiles,11);assert.equal(runtime.sprintfFiles,3);write('runtime-proof.json',runtime);receipt.runtime=runtime;
  const verification=path.join(out,'verification');fs.mkdirSync(verification,{mode:0o755});fs.writeFileSync(path.join(verification,'native-paths.test.cjs'),ordinary(path.join(root,NATIVE)),{flag:'wx',mode:0o644});fs.writeFileSync(path.join(verification,'source-manifest.json'),JSON.stringify({files:manifest}),{flag:'wx',mode:0o644});
  const native=await create(imageId,'native',nativeArguments(root,verification),['--conditions=react-server','--test','--test-reporter=tap','/app/verification/native-paths.test.cjs']);const result=await docker(['container','start','--attach',native.id],{timeout:120000});const nativeState=validateOwnership(await inspect(native.id),native,owner);assert.equal(nativeState.State.Running,false);assert.equal(nativeState.State.ExitCode,0);assert.equal(nativeState.State.OOMKilled,false);receipt.native=validateNativeTap(result.stdout);write('native.tap',result.stdout);await close(native);
  const boot=await create(imageId,'boot',['--read-only','--tmpfs','/tmp:rw,noexec,nosuid,size=64m','--network','bridge','--publish','127.0.0.1:16401:3000','--env','NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:16421','--env','NEXT_PUBLIC_SUPABASE_ANON_KEY=synthetic-ci-public-key','--env','NEXT_PUBLIC_SITE_URL=http://127.0.0.1:16401','--env','NEXT_TELEMETRY_DISABLED=1'],[]);const config=await inspect(boot.id);assert.equal(config.Config.User,'node');assert.deepEqual(config.Config.Cmd,production.Config.Cmd);assert.deepEqual(config.HostConfig.PortBindings,{'3000/tcp':[{HostIp:'127.0.0.1',HostPort:'16401'}]});assert.equal(config.HostConfig.ReadonlyRootfs,true);await docker(['container','start',boot.id]);
  let login;const until=Date.now()+90000;for(let i=0;i<12&&Date.now()<until;i++){try{const r=await request('/login');if(r.status===200){login=r;break;}}catch{/* Bounded anonymous readiness reads only; NEVER retry mutations. */}await new Promise(r=>setTimeout(r,2000));}assert.ok(login&&/sign in/i.test(login.body.toString()),'Actual anonymous login HTML required');const dashboard=await request('/dashboard');assert.equal(dashboard.status,307);assert.match(dashboard.location,/login/i);const dashboardHead=await request('/dashboard','HEAD');assert.equal(dashboardHead.status,307);assert.match(dashboardHead.location,/login/i);assert.equal((await docker(['container','exec',boot.id,'id','-u'])).stdout.trim(),'1000');assert.equal((await docker(['container','exec',boot.id,'node','-p',"require('fs').readFileSync('/app/.next/BUILD_ID','utf8').trim()"])).stdout.trim(),runtime.buildId);write('boot.json',{imageId,buildId:runtime.buildId,uid:1000,loginStatus:login.status,loginSha256:sha(login.body),dashboardStatus:dashboard.status,dashboardLocation:dashboard.location,dashboardHeadStatus:dashboardHead.status,dashboardHeadLocation:dashboardHead.location});const runtimeLogs=await docker(['container','logs',boot.id]);write('runtime.log',runtimeLogs.stdout+runtimeLogs.stderr);const drained=await close(boot);assert.equal(drained.OOMKilled,false);assert.ok([0,143].includes(drained.ExitCode),'Boot must drain normally, not be killed');receipt.bootDrain={exit:drained.ExitCode,oomKilled:drained.OOMKilled};
  assert.equal((await image(imageId)).Id,imageId);assert.deepEqual(sourceManifest(),manifest,'Inputs changed during image acceptance');assert.equal((await run('git',['rev-parse','HEAD'])).stdout.trim(),candidate);assert.equal((await run('git',['diff','--name-only','HEAD'])).stdout.trim(),'');assert.equal(refs.length,0);receipt.state='PASS_FRESH_SOURCE_IMAGE_NATIVE11_TRUST_PROVENANCE_AND_NONROOT_BOOT';
 }catch(e){receipt.state='FAIL_RETAIN_EXACT_EVIDENCE_NOT_ACCEPTANCE';receipt.error=e.message;process.exitCode=1;
 }finally{for(const ref of [...refs]){if(uncertainDockerCommands.length)break;try{await close(ref);}catch(e){receipt.cleanupError=e.message;process.exitCode=1;}}receipt.retained=refs;receipt.closedResources=closedRefs;receipt.commands=commands;receipt.uncertainDockerCommands=uncertainDockerCommands;receipt.finishedAt=new Date().toISOString();if(uncertainDockerCommands.length){receipt.state='FAIL_UNRESOLVED_DOCKER_OPERATION_RETAIN_REFERENCES';receipt.cleanupDeferred='NO_DAEMON_QUIESCENCE_ASSUMED; MAIN_MUST_RECONCILE_EXACT_OWNED_REFERENCES';process.exitCode=1;}else if(refs.length)receipt.state='FAIL_RETAIN_EXACT_OWNED_CONTAINER_REFERENCES';write('result.json',receipt);console.log(JSON.stringify({state:receipt.state,imageId:receipt.imageId||null,native:receipt.native||null,retained:refs.length,error:receipt.error||null}));}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
