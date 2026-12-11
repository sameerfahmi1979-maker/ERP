'use client';
import {useRef, useState} from 'react';
import {Button} from '@/components/ui/button';
import type {QualityEvaluationRow} from '@/lib/ai/quality/contracts';
import {canApproveEvidence, compareRetainedCases, type EvaluationEvidenceDetail} from '@/lib/ai/quality/evaluation-evidence';
import {getAiQualityEvaluationEvidence} from '@/server/actions/ai/quality';

const explanation = {
  synthetic: 'Synthetic comparison only. This decision cannot authorize a provider or recurring filing.',
  manual: 'Manual observations only. The typed approval reference does not verify a provider run.',
  receipt_missing: 'The retained originals or execution receipts could not be matched. Recurring use is blocked.',
  provider_changed: 'The provider configuration, model or revision has changed. Re-evaluate this configuration.',
  dataset_unverified: 'The dataset needs independent approval before this evaluation can qualify.',
  score_mismatch: 'The retained score or dataset hash could not be reproduced. Approval is blocked.',
  failed: 'Correct the failed cases and retain a new comparison before approval.',
  verified: 'Native test evidence matches. This decision covers only the recorded configuration. Recurring filing requires separate current authority.',
};
function References({title, items}: {title: string; items: string[]}) {
  return <div><dt className="font-medium">{title}</dt><dd>
    {items.length ? <ul className="list-disc ps-5">{items.map(value =>
      <li dir="auto" key={value} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</li>)}</ul> : 'None'}
  </dd></div>;
}

export function EvaluationEvidence({evaluation, busy, approve}: {
  evaluation: QualityEvaluationRow;
  busy: boolean;
  approve: (digest: string) => Promise<boolean>;
}) {
  const [evidence, setEvidence] = useState<EvaluationEvidenceDetail | null>(null);
  const [status, setStatus] = useState('');
  const generation = useRef(0);
  async function read(open: boolean) {
    const current = ++generation.current;
    setEvidence(null);
    setStatus('');
    if (!open) return;
    setStatus('Checking original evidence…');
    try {
      const response = await getAiQualityEvaluationEvidence(evaluation.id);
      if (generation.current !== current) return;
      if (response.success) {
        setEvidence(response.data);
        setStatus('');
      } else setStatus(response.error);
    } catch {
      if (generation.current === current) setStatus('Evidence unavailable. Close and reopen to retry.');
    }
  }
  const rows = evidence && compareRetainedCases(evaluation, evidence);
  const candidate = evaluation.candidate;
  return <details onToggle={event => void read(event.currentTarget.open)} className="mt-2">
    <summary className="cursor-pointer font-medium">Review observations and references</summary>
    {status && <p role="status">{status}</p>}
    {evidence && !rows && <p role="alert">The retained cases and results disagree. Approval is blocked.</p>}
    {evidence && rows && <div className="mt-2 space-y-3">
      <p>{explanation[evidence.status]}</p>
      <p>Dataset {evidence.definition.code} · revision {evidence.definition.revision} · {evidence.datasetApprovalMode === 'independent_review' ? 'Independent approval' : 'Independent approval unconfirmed'}</p>
      <p>Author profile {evidence.authorId} · {evidence.reviewerId ? 'Reviewer profile ' + evidence.reviewerId : 'No independent reviewer recorded'}
        {evidence.baselineId && ' · Baseline AI-EV-' + String(evidence.baselineId).padStart(6, '0')}</p>
      <dl className="space-y-1 break-words text-xs">
        <div><dt>Dataset SHA-256</dt><dd className="break-all">{evidence.datasetSha256}</dd></div>
        <div><dt>Recorded reference</dt><dd dir="auto" className="whitespace-pre-wrap">{candidate.approvalReference ?? 'None'}</dd></div>
        <div><dt>Rules version</dt><dd>{candidate.rulesVersion}</dd></div>
        {candidate.documentTypeId && <div><dt>Document type</dt><dd>{candidate.documentTypeId}</dd></div>}
        {candidate.profileRulesHash && <div><dt>Rules SHA-256</dt><dd className="break-all">{candidate.profileRulesHash}</dd></div>}
        {candidate.schemaHash && <div><dt>Schema SHA-256</dt><dd className="break-all">{candidate.schemaHash}</dd></div>}
      </dl>
      <ol className="space-y-2">{rows.map(({reference, observation, passed, regression, matched, missing, extra}) =>
        <li key={reference.caseId} className="rounded border p-2">
          <strong className={passed ? undefined : 'text-destructive'}><bdi className="whitespace-pre-wrap">{reference.caseId}</bdi>
            {passed ? ' · Passed' : ' · Failed'}{reference.critical && ' · Critical'}{regression && ' · Regression'}</strong>
          <dl className="grid gap-2 sm:grid-cols-2">
            <div><dt className="font-medium">Expected</dt><dd dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{reference.expected}</dd></div>
            <div><dt className="font-medium">Observed</dt><dd dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{observation?.actual}</dd></div>
            <References title="Matched references" items={matched}/>
            <References title="Missing references" items={missing}/>
            <References title="Unexpected references" items={extra}/>
          </dl>
        </li>)}</ol>
      {canApproveEvidence(evaluation, evidence) && <Button type="button" size="sm" variant="outline" disabled={busy}
        onClick={() => void approve(evidence.evidenceDigest)}>Approve this result version</Button>}
    </div>}
  </details>;
}
