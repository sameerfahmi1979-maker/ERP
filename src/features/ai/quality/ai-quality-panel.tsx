'use client';
import {useEffect,useRef,useState} from 'react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {ERPChildDialogForm} from '@/components/erp/erp-child-dialog-form';
import {useReadCacheOwner} from '@/components/layout/read-cache-boundary';
import {getAiQualitySnapshot,reviewAiFeedback,saveAiOperationControl,approveAiQualityVersion,saveAiEvaluationDataset,runAiQualityEvaluation,holdAiUncertainTurn} from '@/server/actions/ai/quality';
import type {QualitySnapshot,QualityDataset} from '@/lib/ai/quality/contracts';
import {mayNeedCurrentPage} from '@/lib/observability/stale-page';
import {AiEvaluationEditor} from './evaluation-editor';
type QualityMutation = {
 work:()=>Promise<{success:boolean;uncertain?:boolean;error?:string}>;
 onConfirmed?:()=>void;
};
export function AiQualityPanel({summary=false}:{summary?:boolean}){
 const owner=useReadCacheOwner();if(!owner?.identity||!owner.isLive())return null;
 return <QualitySession key={`${owner.identity.authUserId}:${owner.identity.scopeVersion}:${owner.generation}:${summary}`} summary={summary} live={owner.isLive}/>;
}
function QualitySession({summary,live}:{summary:boolean;live:()=>boolean}){
 const [data,setData]=useState<QualitySnapshot|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[state,setState]=useState(''),[source,setSource]=useState(''),[model,setModel]=useState(''),[profile,setProfile]=useState(''),[age,setAge]=useState(''),[cursor,setCursor]=useState<{feedbackBefore?:number;datasetBefore?:number;evaluationBefore?:number}>({});
 const generation=useRef(0),pending=useRef(false),retained=useRef<QualityMutation|null>(null);
 const [recoveryLocation,setRecoveryLocation]=useState<'evaluation'|'page'|null>(null);
 const uncertain=recoveryLocation!==null;
 const [reading,setReading]=useState(true);
 const [currentVersionUrl,setCurrentVersionUrl]=useState<string|null>(null);
 const interactionBlocked=busy||reading||uncertain||currentVersionUrl!==null;
 const load=async(next=cursor,savedMessage='')=>{
  const n=++generation.current;
  const isCurrent=()=>live()&&generation.current===n;
  setReading(true);
  setData(null);
  try{
   const r=await getAiQualitySnapshot({...next,...(state?{state}:{}),...(source?{source}:{}),...(model.trim()?{model:model.trim()}:{}),...(profile.trim()?{profile:profile.trim()}:{}),...(age?{dateFrom:new Date(Date.now()-Number(age)*86400000).toISOString()}: {})});
   if(!isCurrent())return;
   setCurrentVersionUrl(null);
   setData(r.success?r.data:null);
   setMessage(r.success?savedMessage:[savedMessage,r.error].filter(Boolean).join(' '));
  }catch(error){
   if(!isCurrent())return;
   const url=currentQualityVersionUrl(error);
   setCurrentVersionUrl(url);
   setMessage([savedMessage,url?outdatedQualityPage:unavailableQualityPage].filter(Boolean).join(' '));
  }finally{
   if(isCurrent())setReading(false);
  }
 };
 useEffect(()=>{
  const n=++generation.current;
  let retired=false;
  const isCurrent=()=>!retired&&live()&&generation.current===n;
  void getAiQualitySnapshot({}).then(r=>{
   if(!isCurrent())return;
   if(r.success)setData(r.data);
   else setMessage(r.error);
  }).catch(error=>{
   if(!isCurrent())return;
   const url=currentQualityVersionUrl(error);
   setCurrentVersionUrl(url);
   setMessage(url?outdatedQualityPage:unavailableQualityPage);
  }).finally(()=>{
   if(isCurrent())setReading(false);
  });
  return()=>{retired=true;};
 },[live]);
 const mutate=async(work:QualityMutation['work'],onConfirmed?:QualityMutation['onConfirmed'])=>{
  if(pending.current)return false;
  pending.current=true;
  setBusy(true);
  const request=retained.current??={work,onConfirmed};
  const requestRecoveryLocation=request.onConfirmed?'evaluation':'page';
  try{
   const r=await request.work();
   if(!live())return false;
   if(!r.success){
    setCurrentVersionUrl(null);
    setRecoveryLocation(r.uncertain===true?requestRecoveryLocation:null);
    if(!r.uncertain)retained.current=null;
    setMessage(r.error??'Request was not confirmed.');
    return false;
   }
   retained.current=null;
   setRecoveryLocation(null);
   request.onConfirmed?.();
   const saved='Saved. No business records, prompts or providers were automatically changed.';
   setMessage(saved);
   await load(cursor,saved);
   return true;
  }catch(error){
   if(live()){
    const url=currentQualityVersionUrl(error);
    setCurrentVersionUrl(url);
    setRecoveryLocation(requestRecoveryLocation);
    setMessage(url?'Result is unconfirmed. Keep this tab open and check the saved state in the current version.':'Result is unconfirmed. Recover the retained request before making another change.');
   }
   return false;
  }finally{
   pending.current=false;
   if(live())setBusy(false);
  }
 };
 const evaluationRecovery=recoveryLocation==='evaluation';
 const qualityStatus=<>{message&&<p role="status" className="text-sm">{message}</p>}
  {uncertain&&<Button type="button" disabled={busy} onClick={()=>{const request=retained.current;if(request)void mutate(request.work,request.onConfirmed);}}>Recover original request</Button>}
  {currentVersionUrl&&<a href={currentVersionUrl} target="_blank" rel="noopener noreferrer" className="inline-block rounded-md border px-3 py-2 text-sm font-medium">Open current version in a new tab</a>}
 </>;
 const [feature,setFeature]=useState<'assistant'|'dms_jobs'>('dms_jobs'),[company,setCompany]=useState(''),[limit,setLimit]=useState<string|null>(null),[usd,setUsd]=useState<string|null>(null),[reason,setReason]=useState('');
 const selected=data?.operations?.controls.find(c=>c.feature===feature&&c.companyId===(company?Number(company):null));
 const [controlsOpen,setControlsOpen]=useState(false),[pauseChoice,setPauseChoice]=useState<boolean|null>(null);
 const saveControl=async()=>{const request={feature,companyId:company?Number(company):null,expectedRevision:selected?.revision??0,paused:pauseChoice??selected?.paused??false,dailyLimit:limit===null?selected?.dailyLimit??null:limit?Number(limit):null,dailyUsd:feature!=='dms_jobs'?null:usd===null?selected?.dailyUsd??null:usd?Number(usd):null,reason,requestId:crypto.randomUUID()};if(await mutate(()=>saveAiOperationControl(request))){setControlsOpen(false);setReason('');setLimit(null);setUsd(null);setPauseChoice(null);}};
 const [notes,setNotes]=useState<Record<number,string>>({});
 return <section className="space-y-4 rounded border bg-card p-4" aria-label="AI quality and operations"><div className="flex flex-wrap justify-between gap-2"><div><h2 className="font-semibold">AI quality and operations</h2><p className="text-sm text-muted-foreground">Reviewed corrections, reference checks and recoverable processing.</p></div><Button type="button" size="sm" variant="outline" disabled={busy||reading||uncertain} onClick={()=>void load()}>Refresh quality status</Button></div>
  {!evaluationRecovery&&qualityStatus}
  {!data&&!message&&<p role="status">Loading permitted quality records…</p>}
  {data?.operations&&<div className="space-y-2"><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
   <Metric label="Known estimated cost · last 24 hours" value={`USD ${data.operations.usage.knownCostUsd.toFixed(4)}`} help={`${data.operations.usage.unknownCostCalls} calls have unknown cost. This is not a complete total when costs are missing.`}/>
   <Metric label="Recorded calls · last 24 hours" value={String(data.operations.usage.calls)} help={`Mean latency: ${data.operations.usage.averageLatencyMs===null?'unknown':Math.round(data.operations.usage.averageLatencyMs)+' ms'} (${data.operations.usage.latencySample} samples). Recorded tokens: ${data.operations.usage.inputTokens??'unknown'} in / ${data.operations.usage.outputTokens??'unknown'} out; ${data.operations.usage.unknownTokenCalls} calls have incomplete token counts.`}/>
   <Metric label="Document processing" value={`${data.operations.queue.queued??0} waiting · ${data.operations.queue.running??0} running`} help={`${data.operations.queue.failed??0} failed. Pausing retains jobs and completed stages.`}/>
   <Metric label="Processing profiles" value={`${data.operations.profiles.active} active · ${data.operations.profiles.stale} stale`} help={`${data.operations.profiles.draft} drafts. Provider confidence and connection checks are not factual accuracy.`}/>
  </div><p className="text-xs text-muted-foreground">Observed {new Date(data.operations.asOf).toLocaleString()} · contracts {data.operations.versions.contract} · preparation {data.operations.versions.preparation}. No approved model-quality measurement is assumed from these operational counts.</p></div>}
  {data?.operations&&<details className="rounded border p-3"><summary className="text-sm font-medium">Recorded versions and index freshness</summary><p className="text-xs text-muted-foreground">Last index update: {data.operations.freshness.lastIndexUpdate??'unknown'}; {data.operations.freshness.pendingChunks} pending chunks, {data.operations.freshness.failedChunks} failed chunks, {data.operations.freshness.pendingReviews} open reviews. A last-update timestamp does not prove every source is indexed.</p>{data.operations.models.map(m=><p key={m.code} className="text-sm">{m.code}: {m.model??'model unknown'} · {m.purpose} · {m.enabled?'enabled configuration':'disabled'}</p>)}</details>}
  {!summary&&data?.canOperate&&data.operations?.heldTurns.map(t=><div key={t.id} className="rounded border p-3 text-sm"><strong>{t.reference}</strong> · {t.state} · {new Date(t.createdAt).toLocaleString()}<p className="text-xs text-muted-foreground">The original request remains retained. Holding an uncertain turn permits other questions but never authorises repeating this question automatically.</p>{t.state==='started'&&<Button type="button" size="sm" variant="outline" disabled={interactionBlocked} onClick={()=>void mutate(()=>holdAiUncertainTurn({id:t.id}))}>Hold uncertain turn for review</Button>}</div>)}
  {summary?<p className="text-sm"><a className="underline" href="/admin/settings/ai">Open AI Settings → Quality and operations</a></p>:<>
  {data?.canOperate&&<><Button type="button" size="sm" variant="outline" disabled={interactionBlocked} onClick={()=>setControlsOpen(true)}>Change processing controls</Button><ERPChildDialogForm open={controlsOpen} onOpenChange={setControlsOpen} title="Processing admission controls" mode="edit" isDirty={!!reason||limit!==null||usd!==null||pauseChoice!==null} isSubmitting={busy} closeDisabled={busy||uncertain} onCancel={()=>setControlsOpen(false)} onSubmit={saveControl} submitLabel="Apply reviewed controls" submitDisabled={interactionBlocked}><fieldset disabled={interactionBlocked} className="space-y-2 rounded border p-3"><legend className="text-sm font-medium">Processing controls</legend><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"><label className="text-sm">Operation<select className="block w-full rounded border bg-background text-foreground p-2" value={feature} onChange={e=>{setFeature(e.target.value as typeof feature);setCompany('');setLimit(null);setUsd(null);setPauseChoice(null);}}><option value="dms_jobs">Document processing queue</option><option value="assistant">Assistant turns</option></select></label><label className="text-sm">Scope<select className="block w-full rounded border bg-background text-foreground p-2" disabled={feature==='assistant'} value={company} onChange={e=>{setCompany(e.target.value);setLimit(null);setUsd(null);setPauseChoice(null);}}><option value="">Global</option>{data.operations?.companies.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label className="text-sm">New attempts per rolling 24 hours<Input type="number" min={1} max={10000} value={limit??(selected?.dailyLimit==null?'':String(selected.dailyLimit))} placeholder="No additional limit" onChange={e=>setLimit(e.target.value)}/></label><label className="text-sm">Estimated queue budget · USD / 24h<Input type="number" step="0.000001" min="0.000001" max="1000000" disabled={feature!=='dms_jobs'} value={usd??(selected?.dailyUsd==null?'':String(selected.dailyUsd))} placeholder="No additional budget" onChange={e=>setUsd(e.target.value)}/></label><label className="text-sm">Reason<Input required maxLength={200} value={reason} onChange={e=>setReason(e.target.value)}/></label></div><p className="text-xs text-muted-foreground">Current state: {selected?.paused?'paused':'accepting work under existing safeguards'}; revision {selected?.revision??0}. Attempt limits count admissions. A finite estimated queue budget reserves confirmed token-price ceilings; unknown costs, unpriced OCR and legacy jobs are held. These estimates are not provider billing guarantees. Clear a limit field to remove that additional limit. Assistant controls are global because one turn can span companies.</p><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={pauseChoice??selected?.paused??false} onChange={e=>setPauseChoice(e.target.checked)}/>Pause new processing admissions</label></fieldset></ERPChildDialogForm></>}
  <fieldset disabled={interactionBlocked} className="flex flex-wrap gap-2"><legend className="text-sm font-medium">Feedback review</legend><select aria-label="Feedback status" className="rounded border bg-background text-foreground p-2" value={state} onChange={e=>setState(e.target.value)}><option value="">All permitted states</option>{['pending','accepted','disagreed','rejected'].map(v=><option key={v}>{v}</option>)}</select><select aria-label="Feedback source" className="rounded border bg-background text-foreground p-2" value={source} onChange={e=>setSource(e.target.value)}><option value="">All source kinds</option>{['assistant','intake','preparation','extraction'].map(v=><option key={v}>{v}</option>)}</select><Input aria-label="Model filter" className="max-w-56" placeholder="Recorded model" value={model} onChange={e=>setModel(e.target.value)}/><Input aria-label="Profile filter" className="max-w-56" placeholder="Recorded profile version" value={profile} onChange={e=>setProfile(e.target.value)}/><select aria-label="Feedback age" className="rounded border bg-background text-foreground p-2" value={age} onChange={e=>setAge(e.target.value)}><option value="">Any age</option><option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option></select><Button type="button" variant="outline" size="sm" onClick={()=>{setCursor({});void load({});}}>Apply feedback filters</Button></fieldset>
  {data?.feedback.map(f=><article key={f.id} className="space-y-2 rounded border p-3"><div className="flex flex-wrap gap-2 text-sm"><strong>{f.reference}</strong><span>{f.category.replaceAll('_',' ')} · {f.source.kind} · {f.state}</span></div><p className="whitespace-pre-wrap text-sm">{f.correction}</p><p className="text-xs text-muted-foreground">Model: {typeof f.provenance.model==='string'?f.provenance.model:'unknown'} · prompt: {typeof f.provenance.prompt==='string'?f.provenance.prompt:'unknown'}. Feedback acceptance is not measured model accuracy.</p>{f.canReview&&<fieldset disabled={interactionBlocked} className="flex flex-wrap gap-2"><Input aria-label={`Review note ${f.reference}`} placeholder="Review finding / disagreement" maxLength={200} value={notes[f.id]??''} onChange={e=>setNotes(n=>({...n,[f.id]:e.target.value}))}/>{(['accepted','disagreed','rejected']as const).map(decision=><Button key={decision} type="button" variant="outline" size="sm" disabled={!notes[f.id]?.trim()} onClick={()=>{const request={id:f.id,decision,note:notes[f.id],requestId:crypto.randomUUID()};void mutate(()=>reviewAiFeedback(request));}}>{decision==='accepted'?'Accept for curation':decision==='disagreed'?'Record disagreement':'Reject feedback'}</Button>)}</fieldset>}</article>)}
  {data&&!data.feedback.length&&<p className="text-sm text-muted-foreground">No currently permitted feedback matches. Unshared or revoked-source feedback is not shown.</p>}
  {data?.hasMore.feedback&&<Button type="button" size="sm" variant="outline" disabled={interactionBlocked} onClick={()=>{const next={...cursor,feedbackBefore:data.feedback.at(-1)!.id};setCursor(next);void load(next);}}>Older feedback</Button>}
  {data?.canEvaluate&&<AiEvaluationEditor datasets={data.datasets} evaluations={data.evaluations} feedback={data.feedback} busy={interactionBlocked} saveDataset={(v:QualityDataset,onConfirmed)=>mutate(()=>saveAiEvaluationDataset(v),onConfirmed)} datasetMessage={message} run={(v,onConfirmed)=>mutate(()=>runAiQualityEvaluation(v),onConfirmed)} editorRecovery={evaluationRecovery?qualityStatus:undefined} approve={(kind,id,evidenceDigest)=>mutate(()=>approveAiQualityVersion(kind==='run'?{kind,id,evidenceDigest}:{kind,id}))}/>}
  {data?.hasMore.datasets&&<Button type="button" variant="outline" size="sm" disabled={interactionBlocked} onClick={()=>{const next={...cursor,datasetBefore:data.datasets.at(-1)!.id};setCursor(next);void load(next);}}>Older datasets</Button>}
  {data?.hasMore.evaluations&&<Button type="button" variant="outline" size="sm" disabled={interactionBlocked} onClick={()=>{const next={...cursor,evaluationBefore:data.evaluations.at(-1)!.id};setCursor(next);void load(next);}}>Older evaluations</Button>}
  </>}
 </section>;
}
const outdatedQualityPage='This tab may be on an older application version. Open the current version to check the latest records.';
const unavailableQualityPage='Quality data is unavailable. Check access and the matching database release.';

function currentQualityVersionUrl(error:unknown){
 if(!mayNeedCurrentPage(error))return null;
 const {origin,pathname,search}=window.location;
 return origin+pathname+search;
}

function Metric({label,value,help}:{label:string;value:string;help:string}){return <div className="rounded border p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="font-semibold">{value}</p><p className="text-xs text-muted-foreground">{help}</p></div>;}
