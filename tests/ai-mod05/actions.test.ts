import {beforeEach,expect,it,vi}from 'vitest';
import {qualityWrite,qualityFiltersSchema}from '@/server/ai/quality';
import {retainedCandidateSchema} from '@/lib/ai/quality/contracts';
import {approveAiQualityVersion,getAiQualityEvaluationEvidence,getAiQualitySnapshot,submitAiFeedback,saveAiEvaluationDataset,saveAiOperationControl,runAiQualityEvaluation}from '@/server/actions/ai/quality';
const m=vi.hoisted(()=>({rpc:vi.fn(),auth:vi.fn(),client:vi.fn()}));
vi.mock('@/lib/supabase/server',()=>({createClient:m.client}));vi.mock('@/lib/rbac/check',()=>({getAuthContext:m.auth,canUseApplication:(c:{profile:unknown})=>!!c.profile}));
const source={kind:'assistant',id:7,documentId:null},request={source,requestId:'00000000-0000-4000-8000-000000000001',category:'wrong_person',correction:'SYNTHETIC correction',shareForReview:false};
beforeEach(()=>{vi.resetAllMocks();m.auth.mockResolvedValue({profile:{id:1}});m.client.mockResolvedValue({rpc:m.rpc});m.rpc.mockImplementation(async(name:string)=>name==='f03_current_session_valid'?{data:true,error:null}:{data:{id:1,replayed:false},error:null});});
it('rejects forged caller fields before a database write',async()=>{expect(await submitAiFeedback({...request,actor:999})).toMatchObject({success:false,uncertain:false});expect(m.rpc).not.toHaveBeenCalled();});
it('withdraws write admission when ERP sign-in is not current',async()=>{m.auth.mockResolvedValue({profile:null});expect(await qualityWrite('ai_mod05_feedback',{})).toMatchObject({success:false,uncertain:false});expect(m.client).not.toHaveBeenCalled();});
it.each(['PGRST202','42883','42501','PT409','23514'])('distinguishes definitive rejection/missing release from response loss %s',async code=>{m.rpc.mockImplementation(async name=>name==='f03_current_session_valid'?{data:true,error:null}:{error:{code},data:null});expect(await submitAiFeedback(request)).toMatchObject({success:false,uncertain:false});});
it.each(['08006','57014',undefined])('retains the original write on uncertain transport/timeout %s',async code=>{m.rpc.mockImplementation(async name=>name==='f03_current_session_valid'?{data:true,error:null}:{error:{code},data:null});expect(await submitAiFeedback(request)).toMatchObject({success:false,uncertain:true});});
it('treats a malformed success receipt as uncertain',async()=>{m.rpc.mockImplementation(async name=>name==='f03_current_session_valid'?{data:true,error:null}:{data:{id:null},error:null});expect(await submitAiFeedback(request)).toMatchObject({success:false,uncertain:true});});
it('minimizes credentials, links and mailbox data before retaining correction',async()=>{await submitAiFeedback({...request,correction:'Review synthetic@example.invalid https://example.invalid/private sk-proj-'+'a'.repeat(30)});const body=JSON.stringify(m.rpc.mock.calls[1][1]);expect(body).not.toContain('synthetic@example.invalid');expect(body).not.toContain('https://');expect(body).not.toContain('a'.repeat(30));});
it('does not imply a company-scoped Assistant or unsupported Assistant USD budget',async()=>{const control={feature:'assistant',companyId:1,paused:false,expectedRevision:0,dailyLimit:5,dailyUsd:null,reason:'SYNTHETIC',requestId:request.requestId};expect(await saveAiOperationControl(control)).toMatchObject({success:false,uncertain:false});expect(await saveAiOperationControl({...control,companyId:null,dailyUsd:1})).toMatchObject({success:false,uncertain:false});expect(m.rpc).not.toHaveBeenCalled();});
it('requires representative evaluation approval and exact versions before a run',async()=>{expect(await runAiQualityEvaluation({datasetId:1,candidate:{mode:'reviewed_provider_results'},observations:[],requestId:request.requestId})).toMatchObject({success:false,uncertain:false});expect(m.rpc).not.toHaveBeenCalled();});
it('bounds server filters and accepts profile provenance without widening scope',()=>{expect(qualityFiltersSchema.safeParse({profile:'a'.repeat(64),feedbackBefore:2}).success).toBe(true);expect(qualityFiltersSchema.safeParse({actor:99}).success).toBe(false);expect(qualityFiltersSchema.safeParse({feedbackBefore:-1}).success).toBe(false);});

const nativeDefinition = {
  code: 'SYNTHETIC-READ',
  revision: 1,
  title: ' Synthetic case review ',
  minimized: true,
  feedbackIds: [],
  cases: [{caseId: ' SYN-REF-1 ', language: 'ar', category: 'incorrect_value', expected: ' رمز الاختبار ٠٠٧ ', evidence: [' SYN-DOC-1 '], critical: true}],
};

it('preserves the exact label strings from the retained database definition for review', async () => {
  const dataset = {id: 14, reference: 'AI-DS-000014', definition: nativeDefinition, sha256: 'd'.repeat(64), state: 'draft', canApprove: true};
  m.rpc.mockImplementation(async (name: string) => {
    if (name === 'f03_current_session_valid') return {data: true, error: null};
    if (name === 'ai_mod05_snapshot') return {data: {feedback: [], datasets: [dataset], evaluations: [], canOperate: false, canEvaluate: true}, error: null};
    return {data: null, error: {code: '42501'}};
  });
  const result = await getAiQualitySnapshot();
  expect(result).toMatchObject({success: true, data: {datasets: [dataset]}});
});

it('continues normalizing labels when saving a new dataset revision', async () => {
  expect(await saveAiEvaluationDataset(nativeDefinition)).toMatchObject({success: true});
  expect(m.rpc).toHaveBeenCalledWith('ai_mod05_evaluate', {
    p_action: 'dataset',
    p_data: {definition: {
      code: 'SYNTHETIC-READ',
      revision: 1,
      title: 'Synthetic case review',
      minimized: true,
      feedbackIds: [],
      cases: [{caseId: 'SYN-REF-1', language: 'ar', category: 'incorrect_value', expected: 'رمز الاختبار ٠٠٧', evidence: ['SYN-DOC-1'], critical: true}],
    }},
  });
});

it('sends exact observation labels to the native scorer', async () => {
  const observations = [{caseId: ' SYN-REF-1 ', actual: ' رمز الاختبار ٠٠٧ ', evidence: [' SYN,DOC-1 ']}];
  expect(await runAiQualityEvaluation({
    datasetId: 14,
    baselineId: null,
    requestId: request.requestId,
    candidate: {
      mode: 'synthetic_contract', model: null, promptVersion: 'syn/1', rulesVersion: 'syn/2',
      documentTypeId: null, profileRulesHash: null, schemaHash: null, approvalReference: null,
    },
    observations,
  })).toMatchObject({success: true});
  expect(m.rpc).toHaveBeenCalledWith('ai_mod05_evaluate', {
    p_action: 'run',
    p_data: expect.objectContaining({observations}),
  });
});

const reviewedCandidate = {
  mode: 'reviewed_provider_results', model: 'SYN-MODEL', promptVersion: 'syn/1', rulesVersion: 'syn/2',
  documentTypeId: 7, profileRulesHash: 'a'.repeat(64), schemaHash: 'b'.repeat(64), approvalReference: 'SYN-ONLY',
} as const;
const fill = {configurationId: 11, revision: '2026-12-01T00:00:00.123456+04:00', resultId: 21};
const review = {configurationId: 12, revision: '2026-12-01T10:00:00Z', receiptId: 22};
const execution = {fill, review, evidenceSha256: 'c'.repeat(64)};
const retained = {...reviewedCandidate, providerExecution: execution};

it('reads exact native execution references alongside legacy reviewed and synthetic candidates', async () => {
  const synthetic = {
    ...reviewedCandidate, mode: 'synthetic_contract', model: null, documentTypeId: null,
    profileRulesHash: null, schemaHash: null, approvalReference: null,
  };
  const evaluations = [retained, reviewedCandidate, synthetic].map((candidate, index) => ({
    id: 30 - index, reference: 'SYN-' + index, datasetId: 14, candidate, state: 'draft',
    canApprove: false, createdAt: '2026-12-02T00:00:00Z', reviewedAt: null,
    result: {total: 1, passed: 0, criticalFailures: 1, regressions: [], cases: [{caseId: 'SYN', passed: false}],
      eligible: false, measurement: candidate.mode},
  }));
  m.rpc.mockImplementation(async (name: string) => {
    if (name === 'f03_current_session_valid') return {data: true, error: null};
    if (name === 'ai_mod05_snapshot') return {data: {feedback: [], datasets: [], evaluations, canOperate: false, canEvaluate: true}, error: null};
    return {data: null, error: {code: '42501'}};
  });
  const result = await getAiQualitySnapshot();
  expect(result.success && result.data.evaluations).toEqual(evaluations);
  expect(m.rpc.mock.calls.map(([name]) => name)).toEqual([
    'f03_current_session_valid', 'ai_mod05_snapshot', 'ai_mod05_operations', 'f03_current_session_valid',
  ]);
});

it('rejects client-supplied execution references before any RPC and still accepts ordinary provider observations', async () => {
  const run = {datasetId: 14, baselineId: null, requestId: request.requestId, observations: [{caseId: 'SYN', actual: 'hold', evidence: []}]};
  expect(await runAiQualityEvaluation({...run, candidate: retained})).toMatchObject({success: false, uncertain: false});
  expect(m.client).not.toHaveBeenCalled();
  expect(m.rpc).not.toHaveBeenCalled();
  expect(await runAiQualityEvaluation({...run, candidate: reviewedCandidate})).toMatchObject({success: true});
  expect(m.rpc).toHaveBeenCalledWith('ai_mod05_evaluate', {p_action: 'run', p_data: {...run, candidate: reviewedCandidate}});
});

it.each([
  {mode: 'synthetic_contract'}, {documentTypeId: null}, {profileRulesHash: null}, {schemaHash: null},
  {model: null}, {approvalReference: ' '}, {extra: true}, {providerExecution: null},
  {providerExecution: {...execution, extra: true}},
  {providerExecution: {...execution, evidenceSha256: 'A'.repeat(64)}},
  {providerExecution: {...execution, evidenceSha256: 'a'.repeat(63)}},
  {providerExecution: {...execution, fill: review}}, {providerExecution: {...execution, review: fill}},
  {providerExecution: {...execution, fill: {...fill, receiptId: 22}}},
  {providerExecution: {...execution, review: {...review, resultId: 21}}},
  {providerExecution: {...execution, fill: {...fill, resultId: 0}}},
  {providerExecution: {...execution, review: {...review, configurationId: '12'}}},
  {providerExecution: {...execution, fill: {...fill, configurationId: 1.5}}},
  {providerExecution: {...execution, review: {...review, receiptId: Number.MAX_SAFE_INTEGER + 1}}},
])('rejects invalid retained execution membership %#', patch => {
  expect(retainedCandidateSchema.safeParse({...retained, ...patch}).success).toBe(false);
});

it.each([
  '0000-01-01T00:00:00Z', '2026-02-29T00:00:00Z', '2026-12-01T00:00Z', '2026-12-01T12:00:00',
  '2026-12-01T00:00:00.1234567Z', '2026-12-01T00:00:00+16:00', '2026-12-01T24:00:00.000001Z',
  '2026-12-01T23:59:61Z', '2026-12-01T23:59:60.000001Z', '2026-12-01T00:00:00Z ',
])('rejects malformed or lossy provider revisions %s', revision => {
  const providerExecution = {...execution, review: {...review, revision}};
  expect(retainedCandidateSchema.safeParse({...retained, providerExecution}).success).toBe(false);
});

it.each(['2024-02-29T00:00:00-15:59', '2026-12-01T23:58:60.999999Z', '2026-12-01T24:00:00.000000Z'])(
  'preserves native timestamp precision and valid boundary values %s',
  revision => {
    const value = {...retained, providerExecution: {...execution, fill: {...fill, revision}}};
    expect(retainedCandidateSchema.parse(value)).toEqual(value);
  },
);

it('accepts only an evidence-bound run approval and rejects user-supplied reviewer or decision fields', async () => {
  const version = {kind: 'run', id: 14};
  const evidenceDigest = 'e'.repeat(64);
  expect(await approveAiQualityVersion(version)).toMatchObject({success: false, uncertain: false});
  expect(await approveAiQualityVersion({...version, evidenceDigest, reviewer: 8})).toMatchObject({success: false});
  expect(m.rpc).not.toHaveBeenCalled();
  expect(await approveAiQualityVersion({...version, evidenceDigest})).toMatchObject({success: true});
  expect(m.rpc).toHaveBeenCalledWith('ai_mod05_approve_evidence', {p_evaluation: 14, p_evidence_digest: evidenceDigest});
});

it('routes a native reference through server resolution without accepting supplied pins', async () => {
  const run = {datasetId: 14, baselineId: null, requestId: request.requestId,
    observations: [{caseId: 'SYN', actual: 'hold', evidence: []}],
    candidate: {...reviewedCandidate, approvalReference: 'DMS-RECEIPT/11/22'}};
  expect(await runAiQualityEvaluation(run)).toMatchObject({success: true});
  expect(m.rpc).toHaveBeenCalledWith('ai_mod05_record_receipt', {p_data: run});
});

it('withdraws exact retained observations on a revoked session or mismatched evaluation', async () => {
  const detail = {evaluationId: 14, datasetId: 11, datasetSha256: 'a'.repeat(64), evidenceDigest: 'e'.repeat(64),
    authorId: 3, reviewerId: null, baselineId: null, canApprove: false, status: 'manual',
    definition: nativeDefinition, observations: [{caseId: ' SYN-REF-1 ', actual: ' retained ', evidence: []}]};
  m.rpc.mockResolvedValueOnce({data: true}).mockResolvedValueOnce({data: detail}).mockResolvedValueOnce({data: false});
  expect(await getAiQualityEvaluationEvidence(14)).toMatchObject({success: false});
  m.rpc.mockResolvedValueOnce({data: true}).mockResolvedValueOnce({data: detail}).mockResolvedValueOnce({data: true});
  expect(await getAiQualityEvaluationEvidence(15)).toMatchObject({success: false});
  m.rpc.mockResolvedValueOnce({data: true}).mockResolvedValueOnce({data: detail}).mockResolvedValueOnce({data: true});
  expect(await getAiQualityEvaluationEvidence(14)).toEqual({success: true, data: detail});
});
