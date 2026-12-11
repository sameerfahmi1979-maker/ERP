'use client';
import {type ReactNode,useState} from 'react';
import {EvaluationEvidence} from './evaluation-evidence';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {ERPChildDialogForm} from '@/components/erp/erp-child-dialog-form';
import type {QualityDataset,QualityDatasetRow,QualityEvaluationRow,QualityFeedback,QualityCandidate,QualityObservations,RetainedProviderExecution} from '@/lib/ai/quality/contracts';
type Props={datasets:QualityDatasetRow[];evaluations:QualityEvaluationRow[];feedback:QualityFeedback[];busy:boolean;saveDataset:(v:QualityDataset,onConfirmed:()=>void)=>Promise<boolean>;datasetMessage?:string;run:(v:{datasetId:number;baselineId:number|null;candidate:QualityCandidate;observations:QualityObservations;requestId:string},onConfirmed:()=>void)=>Promise<boolean>;editorRecovery?:ReactNode;approve:(kind:'dataset'|'run',id:number,evidenceDigest?:string)=>Promise<boolean>};
type DraftCase = Omit<QualityDataset['cases'][number], 'evidence'> & {evidenceText: string};
const emptyCase = (): DraftCase => ({
  caseId: '', language: 'en', category: 'incorrect_value', expected: '', evidenceText: '', critical: true,
});
export function AiEvaluationEditor({datasets,evaluations,feedback,busy,saveDataset,datasetMessage,run,editorRecovery,approve}:Props){
 const [open,setOpen]=useState(false);
 const [selected,setSelected]=useState<QualityDatasetRow|null>(null);
 return <div className="space-y-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium">Reference cases and version evaluations</h3><Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>setOpen(true)}>New dataset revision</Button></div>
 <p className="text-sm text-muted-foreground">Reference checks are exact fact and evidence comparisons. Synthetic results demonstrate contracts. Manual provider observations cannot qualify a profile. Native receipts require independent review. No model or prompt is activated here.</p>
 {datasets.map(dataset => (
  <article key={dataset.id} className="space-y-3 rounded border p-3">
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1 text-sm">
        <strong>{dataset.reference} · <bdi className="whitespace-pre-wrap [overflow-wrap:anywhere]">{dataset.definition.title}</bdi></strong>
        <p>{dataset.definition.code} · revision {dataset.definition.revision} · {dataset.definition.cases.length} cases · {dataset.state}</p>
        <ApprovalModeLabel mode={dataset.approvalMode} />
      </div>
      {dataset.state === 'approved' && (
        <Button type="button" size="sm" disabled={busy} onClick={() => setSelected(dataset)}>Record candidate results</Button>
      )}
    </div>
    <DatasetCaseReview dataset={dataset} busy={busy} approve={approve} />
  </article>
 ))}
 {evaluations.map(e => (
   <article key={e.id} className="rounded border p-3 text-sm">
     <strong>{e.reference}</strong>
     <p>{datasets.find(d => d.id === e.datasetId)?.reference ?? 'Original dataset'} · {new Date(e.createdAt).toLocaleString()} · {e.reviewedAt ? 'Decided ' + new Date(e.reviewedAt).toLocaleString() : 'Approval pending'}</p>
     <ApprovalModeLabel mode={e.approvalMode} />
     <p>{e.result.passed}/{e.result.total} reference checks passed · {e.result.criticalFailures} critical failures · {e.result.regressions.length} regressions · {e.state}</p>
     <p className="text-xs text-muted-foreground">
       {e.candidate.mode === 'synthetic_contract' ? 'Synthetic contract evidence' :
         'providerExecution' in e.candidate ? 'Recorded provider execution references' : 'Operator-supplied provider observations'}
       {' · '}{e.candidate.model ?? 'Model not applicable / unknown'} · {e.candidate.promptVersion}. JSON validity and model confidence do not establish factual accuracy.
     </p>
     {'providerExecution' in e.candidate && <ProviderExecutionDetails execution={e.candidate.providerExecution} />}
     <EvaluationEvidence evaluation={e} busy={busy} approve={digest => approve('run', e.id, digest)} />
     {!e.result.eligible && <p className="text-destructive">Activation is on hold because reference cases failed or regressed.</p>}
   </article>
 ))}
 {open&&<DatasetDraftDialog feedback={feedback} busy={busy} saveDataset={saveDataset} datasetMessage={datasetMessage} editorRecovery={editorRecovery} close={()=>setOpen(false)}/>}
 {selected&&<RunEditor key={selected.id} dataset={selected} evaluations={evaluations} busy={busy} run={run} recoveryActions={editorRecovery} close={()=>setSelected(null)}/>}
 </div>;
}
function ApprovalModeLabel({mode}: {mode: QualityDatasetRow['approvalMode']}) {
  if (!mode) return null;
  return <p className="text-xs text-muted-foreground">
    {mode === 'global_admin_override' ? 'Audited Global Admin self-approval · recorded exception only. Recurring use requires independent review.' : 'Independent approval'}
  </p>;
}

type DraftDialogProps = Pick<Props, 'feedback' | 'busy' | 'saveDataset' | 'datasetMessage' | 'editorRecovery'> & {close: () => void};

function DatasetDraftDialog({feedback, busy, saveDataset, datasetMessage, editorRecovery, close}: DraftDialogProps) {
 const [code, setCode] = useState('');
 const [title, setTitle] = useState('');
 const [revision, setRevision] = useState(1);
 const [cases, setCases] = useState<DraftCase[]>(() => [emptyCase()]);
 const [curated, setCurated] = useState<number[]>([]);
 const [rejected, setRejected] = useState(false);
 const dirty = Boolean(code || title || revision !== 1 || curated.length || cases.length !== 1 ||
   cases.some(row => row.caseId || row.expected || row.evidenceText.length || row.language !== 'en' || row.category !== 'incorrect_value' || !row.critical));
 const save = async () => {
   setRejected(false);
   const submittedCases = cases.map(({evidenceText, ...row}) => ({
     ...row, evidence: evidenceText.split(',').map(value => value.trim()).filter(Boolean),
   }));
   const saved = await saveDataset({code, revision, title, cases: submittedCases, feedbackIds: curated, minimized: true}, close);
   if (!saved) setRejected(true);
 };
 return <ERPChildDialogForm open onOpenChange={next => {if (!next) close();}} title="Minimized evaluation dataset" mode="add" size="workbench"
   isDirty={dirty} isSubmitting={busy} closeDisabled={busy} onCancel={close} onSubmit={save} submitDisabled={busy}
   submitLabel="Retain dataset revision" recoveryActions={editorRecovery}>
 {rejected && !busy && datasetMessage && <p role="alert" className="text-sm text-destructive">{datasetMessage}</p>}
 <fieldset disabled={busy} className="space-y-3"><p className="text-sm">Use synthetic aliases or independently reviewed minimized examples. Keep personal details, credentials and full business documents out of the dataset. A different authorised person approves each revision.</p><div className="grid gap-3 sm:grid-cols-3"><label className="text-sm">Dataset code<Input required pattern="[A-Z][A-Z0-9_-]{2,59}" value={code} onChange={e=>setCode(e.target.value)}/></label><label className="text-sm">Title<Input required maxLength={200} value={title} onChange={e=>setTitle(e.target.value)}/></label><label className="text-sm">Revision<Input required type="number" min={1} value={revision} onChange={e=>setRevision(Number(e.target.value))}/></label></div>
 {cases.map((c,index)=><fieldset key={index} className="grid gap-2 rounded border p-3 sm:grid-cols-2"><legend className="text-sm">Reference case {index+1}</legend><label className="text-sm">Case reference<Input required maxLength={200} value={c.caseId} onChange={e=>setCases(v=>v.map((r,i)=>i===index?{...r,caseId:e.target.value}:r))}/></label><label className="text-sm">Language<select className="block w-full rounded border bg-background text-foreground p-2" value={c.language} onChange={e=>setCases(v=>v.map((r,i)=>i===index?{...r,language:e.target.value as typeof c.language}:r))}><option value="en">English</option><option value="ar">Arabic</option><option value="bilingual">Bilingual</option></select></label><label className="text-sm">Expected fact or outcome<Input required maxLength={200} value={c.expected} onChange={e=>setCases(v=>v.map((r,i)=>i===index?{...r,expected:e.target.value}:r))}/></label><label className="text-sm">Expected evidence references (comma separated)<Input maxLength={1000} value={c.evidenceText} onChange={event => {
   const evidenceText = event.target.value;
   setCases(rows => rows.map((row, i) => i === index ? {...row, evidenceText} : row));
 }}/></label><label className="text-sm">Issue family<select className="block w-full rounded border bg-background text-foreground p-2" value={c.category} onChange={e=>setCases(v=>v.map((r,i)=>i===index?{...r,category:e.target.value as typeof c.category}:r))}>{['wrong_person','wrong_document','incorrect_value','unsupported_answer','missing_result'].map(x=><option key={x}>{x}</option>)}</select></label><label className="flex gap-2 text-sm"><input type="checkbox" checked={c.critical} onChange={e=>setCases(v=>v.map((r,i)=>i===index?{...r,critical:e.target.checked}:r))}/>Critical case</label><Button type="button" variant="ghost" size="sm" disabled={cases.length===1} onClick={()=>setCases(v=>v.filter((_,i)=>i!==index))}>Remove case</Button></fieldset>)}
 <Button type="button" variant="outline" size="sm" disabled={cases.length>=100} onClick={()=>setCases(v=>[...v,emptyCase()])}>Add reference case</Button>
 <fieldset><legend className="text-sm font-medium">Accepted feedback used for curation</legend>{feedback.filter(f=>f.state==='accepted').map(f=><label className="flex gap-2 text-sm" key={f.id}><input type="checkbox" checked={curated.includes(f.id)} onChange={e=>setCurated(v=>e.target.checked?[...v,f.id]:v.filter(i=>i!==f.id))}/>{f.reference} — {f.category.replaceAll('_',' ')}</label>)}</fieldset>
 </fieldset></ERPChildDialogForm>;
}

const caseLanguages = {en: 'English', ar: 'Arabic', bilingual: 'Bilingual'};
const caseCategories = {
  wrong_person: 'Wrong person',
  wrong_document: 'Wrong document',
  incorrect_value: 'Incorrect value',
  unsupported_answer: 'Unsupported answer',
  missing_result: 'Missing result',
};

function DatasetCaseReview({dataset, busy, approve}: {dataset: QualityDatasetRow; busy: boolean; approve: Props['approve']}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">Review minimized cases</summary>
      {expanded && (
        <div className="mt-3 space-y-3 text-sm">
          <p>Dataset SHA-256 <code className="break-all">{dataset.sha256}</code></p>
          <ol className="list-decimal space-y-2 ps-5">
            {dataset.definition.cases.map(referenceCase => (
              <li key={referenceCase.caseId} className="space-y-2 rounded border p-3">
                <h4 dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere] font-medium">{referenceCase.caseId}</h4>
                <p className="text-muted-foreground">
                  {caseLanguages[referenceCase.language]} · {caseCategories[referenceCase.category]} · <span>{referenceCase.critical ? 'Critical' : 'Noncritical'}</span>
                </p>
                <dl className="space-y-2">
                  <div>
                    <dt className="font-medium">Expected fact or outcome</dt>
                    <dd dir="auto" lang={referenceCase.language === 'bilingual' ? undefined : referenceCase.language} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{referenceCase.expected}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Expected evidence references</dt>
                    <dd>
                      {referenceCase.evidence.length > 0 ? (
                        <ul className="list-disc ps-5">
                          {referenceCase.evidence.map((evidence, index) => (
                            <li key={index} dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{evidence}</li>
                          ))}
                        </ul>
                      ) : <span className="text-muted-foreground">No expected evidence references</span>}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
          <p>Dataset approval covers these minimized cases only. A Global Administrator approving their own revision records a pilot exception. Recurring use requires independent dataset and evaluation reviews.</p>
          {dataset.canApprove && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void approve('dataset', dataset.id)}>Approve minimized cases</Button>
          )}
        </div>
      )}
    </details>
  );
}

function ProviderExecutionDetails({execution}: {execution: RetainedProviderExecution}) {
  return (
    <dl className="my-2 grid gap-2 text-xs sm:grid-cols-2">
      <div>
        <dt className="font-medium">AI Fill execution</dt>
        <dd>Configuration {execution.fill.configurationId} · result {execution.fill.resultId}</dd>
        <dd><code>{execution.fill.revision}</code></dd>
      </div>
      <div>
        <dt className="font-medium">Independent Review execution</dt>
        <dd>Configuration {execution.review.configurationId} · receipt {execution.review.receiptId}</dd>
        <dd><code>{execution.review.revision}</code></dd>
      </div>
      <div className="sm:col-span-2">
        <dt className="font-medium">Reviewed evidence SHA-256</dt>
        <dd><code className="break-all">{execution.evidenceSha256}</code></dd>
      </div>
    </dl>
  );
}

function RunEditor({dataset,evaluations,busy,run,recoveryActions,close}:{dataset:QualityDatasetRow;evaluations:QualityEvaluationRow[];busy:boolean;run:Props['run'];recoveryActions?:ReactNode;close:()=>void}){
 const [mode,setMode]=useState<QualityCandidate['mode']>('synthetic_contract'),[model,setModel]=useState(''),[prompt,setPrompt]=useState(''),[rules,setRules]=useState(''),[approval,setApproval]=useState(''),[baseline,setBaseline]=useState('');
 const [type,setType]=useState(''),[profileHash,setProfileHash]=useState(''),[schemaHash,setSchemaHash]=useState('');
 const [observations,setObservations]=useState(() => dataset.definition.cases.map(c => ({caseId: c.caseId, actual: '', evidenceText: ''})));
 const submit = async () => {
   await run({
     datasetId: dataset.id,
     baselineId: baseline ? Number(baseline) : null,
     candidate: {
       mode, model: model || null, promptVersion: prompt, rulesVersion: rules,
       documentTypeId: type ? Number(type) : null, profileRulesHash: profileHash || null,
       schemaHash: schemaHash || null, approvalReference: approval || null,
     },
     observations: observations.map(({caseId, actual, evidenceText}) => ({caseId, actual, evidence: evidenceText.split('\n').filter(Boolean)})),
     requestId: crypto.randomUUID(),
   },close);
 };
 return <ERPChildDialogForm open onOpenChange={v=>{if(!v)close();}} title={`Evaluate ${dataset.definition.title}`} mode="add" size="workbench" isDirty={observations.some(o=>!!o.actual||!!o.evidenceText)||!!prompt} isSubmitting={busy} closeDisabled={busy} onCancel={close} submitDisabled={busy} submitLabel="Retain comparison results" onSubmit={submit} recoveryActions={recoveryActions}>
 <fieldset disabled={busy} className="space-y-3"><div className="grid gap-3 sm:grid-cols-2"><label className="text-sm">Evidence kind<select className="block w-full rounded border bg-background text-foreground p-2" value={mode} onChange={e=>setMode(e.target.value as typeof mode)}><option value="synthetic_contract">Synthetic contract checks</option><option value="reviewed_provider_results">Manual provider observations</option></select></label><label className="text-sm">Recorded model<Input required={mode==='reviewed_provider_results'} value={model} maxLength={200} onChange={e=>setModel(e.target.value)}/></label><label className="text-sm">Prompt version<Input required value={prompt} maxLength={200} onChange={e=>setPrompt(e.target.value)}/></label><label className="text-sm">Rules version<Input required value={rules} maxLength={200} onChange={e=>setRules(e.target.value)}/></label><label className="text-sm">Sample approval or native receipt reference<Input required={mode==='reviewed_provider_results'} value={approval} maxLength={200} onChange={e=>setApproval(e.target.value)}/></label><label className="text-sm">Approved comparison baseline<select className="block w-full rounded border bg-background text-foreground p-2" value={baseline} onChange={e=>setBaseline(e.target.value)}><option value="">First baseline</option>{evaluations.filter(e=>e.datasetId===dataset.id&&e.state==='approved').map(e=><option key={e.id} value={e.id}>{e.reference}</option>)}</select></label></div>
 {mode === 'reviewed_provider_results' && <p className="text-sm">For held-out catalog cases, enter DMS-RECEIPT/ followed by the Fill result ID and Review receipt ID separated by a slash. The server verifies both originals and the exact configuration. Other references retain manual observations only and cannot qualify a provider.</p>}
 <details><summary className="text-sm">Bind a processing-profile evaluation</summary><div className="grid gap-3 sm:grid-cols-3"><label className="text-sm">Document type ID<Input type="number" min={1} value={type} onChange={e=>setType(e.target.value)}/></label><label className="text-sm">Exact rules hash<Input required={!!type} pattern="[a-f0-9]{64}" value={profileHash} onChange={e=>setProfileHash(e.target.value)}/></label><label className="text-sm">Exact schema hash<Input required={!!type} pattern="[a-f0-9]{64}" value={schemaHash} onChange={e=>setSchemaHash(e.target.value)}/></label></div><p className="text-xs text-muted-foreground">Use the hashes from the recorded profile revision. An unrelated or synthetic evaluation cannot enable a live processing profile.</p></details>
 {observations.map((observation, index) => (
   <fieldset key={observation.caseId} className="space-y-2 rounded border p-3">
     <legend className="text-sm"><bdi className="whitespace-pre-wrap">{observation.caseId}</bdi> · {dataset.definition.cases[index].language}</legend>
     <p className="text-sm">Expected: <bdi className="whitespace-pre-wrap [overflow-wrap:anywhere]">{dataset.definition.cases[index].expected}</bdi></p>
     <label className="text-sm">
       Actual observed fact / outcome
       <Input required dir="auto" maxLength={400} value={observation.actual} onChange={event => {
         const actual = event.target.value;
         setObservations(rows => rows.map((row, i) => i === index ? {...row, actual} : row));
       }}/>
     </label>
     <label className="text-sm">
       Actual evidence references (one per line)
       <Textarea dir="auto" value={observation.evidenceText} onChange={event => {
         const evidenceText = event.target.value;
         setObservations(rows => rows.map((row, i) => i === index ? {...row, evidenceText} : row));
       }}/>
     </label>
   </fieldset>
 ))}
 <p className="text-xs text-muted-foreground">This records observations without calling a paid model. The server checks every case and requires a different authorised approver. A typed reference cannot qualify a provider for recurring use. Only native records can establish provider execution.</p>
 </fieldset></ERPChildDialogForm>;
}
