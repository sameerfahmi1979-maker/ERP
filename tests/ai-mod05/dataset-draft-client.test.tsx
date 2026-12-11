// @vitest-environment jsdom
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {AiQualityPanel} from '@/features/ai/quality/ai-quality-panel';
import type {QualityDataset} from '@/lib/ai/quality/contracts';

const actions = vi.hoisted(() => ({snapshot: vi.fn(), save: vi.fn()}));
const session = vi.hoisted(() => ({identity: {authUserId: 'synthetic', scopeVersion: 'one'}, generation: 1, isLive: () => true}));
vi.mock('@/components/layout/read-cache-boundary', () => ({useReadCacheOwner: () => session}));
vi.mock('@/server/actions/ai/quality', () => ({
  getAiQualitySnapshot: actions.snapshot, saveAiEvaluationDataset: actions.save,
  reviewAiFeedback: vi.fn(), saveAiOperationControl: vi.fn(), approveAiQualityVersion: vi.fn(),
  runAiQualityEvaluation: vi.fn(), holdAiUncertainTurn: vi.fn(),
}));
const snapshot = {
  feedback: [{id: 9, reference: 'SYN-FEEDBACK', source: {kind: 'extraction'}, state: 'accepted', category: 'incorrect_value', provenance: {}, correction: 'Synthetic correction'}],
  datasets: [], evaluations: [], canEvaluate: true, canOperate: false,
  hasMore: {feedback: false, datasets: false, evaluations: false},
};
const change = (field: HTMLElement, value: string) => fireEvent.change(field, {target: {value}});
function draft() { return within(screen.getByRole('dialog')); }
async function openDraft() {
  fireEvent.click(await screen.findByRole('button', {name: 'New dataset revision'}));
  return draft();
}
async function fillDraft() {
  const form = await openDraft();
  change(form.getByLabelText('Dataset code'), 'SYN_DATA');
  change(form.getByLabelText('Title'), 'Synthetic draft');
  change(form.getByLabelText('Revision'), '3');
  change(form.getByLabelText('Case reference'), 'CASE-A');
  change(form.getByLabelText('Expected fact or outcome'), 'Fact A');
  change(form.getByLabelText(/Expected evidence references/), 'REF-A');
  fireEvent.click(form.getByLabelText(/SYN-FEEDBACK/));
  fireEvent.click(form.getByRole('button', {name: 'Add reference case'}));
  change(form.getAllByLabelText('Case reference')[1], 'CASE-B');
  change(form.getAllByLabelText('Expected fact or outcome')[1], 'Fact B');
  return form;
}
function submit() { fireEvent.click(draft().getByRole('button', {name: 'Retain dataset revision'})); }
async function expectFreshDraft() {
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const form = await openDraft();
  for (const label of ['Dataset code', 'Title', 'Case reference', 'Expected fact or outcome', /Expected evidence references/]) {
    const fields = form.getAllByLabelText(label);
    expect(fields).toHaveLength(1);
    expect((fields[0] as HTMLInputElement).value).toBe('');
  }
  expect((form.getByLabelText('Revision') as HTMLInputElement).value).toBe('1');
  expect((form.getByLabelText(/SYN-FEEDBACK/) as HTMLInputElement).checked).toBe(false);
  expect((form.getByLabelText('Critical case') as HTMLInputElement).checked).toBe(true);
  fireEvent.click(form.getByRole('button', {name: 'Cancel'}));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}
beforeEach(() => {
  vi.resetAllMocks();
  actions.snapshot.mockResolvedValue({success: true, data: snapshot});
});
afterEach(cleanup);

it('preserves separators while typing and saves distinct evidence references per case', async () => {
  actions.save.mockResolvedValue({success: true, data: {id: 47, replayed: false}});
  render(<AiQualityPanel/>);
  const form = await fillDraft();
  const field = form.getAllByLabelText(/Expected evidence references/)[0] as HTMLInputElement;
  for (const char of ', REF-B, , REF-C,') change(field, field.value + char);
  expect(field.value).toBe('REF-A, REF-B, , REF-C,');
  submit();
  await waitFor(() => expect(actions.save).toHaveBeenCalledTimes(1));
  const saved: QualityDataset = actions.save.mock.calls[0][0];
  expect(saved.cases.map(row => row.evidence)).toEqual([['REF-A', 'REF-B', 'REF-C'], []]);
  expect(saved.cases[0]).not.toHaveProperty('evidenceText');
});

it('closes on the confirmed receipt and starts the next revision with a single blank case', async () => {
  actions.save.mockImplementation(async (definition: QualityDataset) => {
    actions.snapshot.mockResolvedValue({success: true, data: {...snapshot, datasets: [{
      id: 44, reference: 'SYN-RECEIPT', definition, state: 'draft', canApprove: false, sha256: 'a'.repeat(64),
    }]}});
    return {success: true, data: {id: 44, replayed: false}};
  });
  render(<AiQualityPanel/>);
  await fillDraft();
  submit();
  await screen.findByText(/SYN-RECEIPT/);
  await expectFreshDraft();
  expect(actions.save).toHaveBeenCalledTimes(1);
});

it('keeps editable entries after a definite rejection and saves the corrected input', async () => {
  actions.save.mockResolvedValueOnce({success: false, uncertain: false, error: 'Invalid synthetic revision'})
    .mockResolvedValueOnce({success: true, data: {id: 45, replayed: false}});
  render(<AiQualityPanel/>);
  await fillDraft();
  submit();
  await waitFor(() => expect(actions.save).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((draft().getByRole('button', {name: 'Retain dataset revision'}) as HTMLButtonElement).disabled).toBe(false));
  expect((draft().getByLabelText('Title') as HTMLInputElement).value).toBe('Synthetic draft');
  expect(draft().getAllByLabelText('Case reference')).toHaveLength(2);
  change(draft().getByLabelText('Revision'), '4');
  submit();
  await expectFreshDraft();
  expect(actions.save.mock.calls[1][0]).toMatchObject({revision: 4, feedbackIds: [9]});
});

it('recovers the original uncertain write inside the dialog and closes on its replayed receipt', async () => {
  actions.save.mockRejectedValueOnce(new Error('Synthetic lost response'))
    .mockResolvedValueOnce({success: true, data: {id: 46, replayed: true}});
  render(<AiQualityPanel/>);
  await fillDraft();
  submit();
  const recover = await draft().findByRole('button', {name: 'Recover original request'});
  expect(recover.closest('[inert]')).toBeNull();
  expect((draft().getByRole('button', {name: 'Retain dataset revision'}) as HTMLButtonElement).disabled).toBe(true);
  expect((draft().getByLabelText('Title') as HTMLInputElement).value).toBe('Synthetic draft');
  fireEvent.click(recover);
  await expectFreshDraft();
  expect(actions.save).toHaveBeenCalledTimes(2);
  expect(actions.save.mock.calls[1][0]).toBe(actions.save.mock.calls[0][0]);
});

it('starts fresh after the operator explicitly discards an edited draft', async () => {
  render(<AiQualityPanel/>);
  await fillDraft();
  fireEvent.click(draft().getByRole('button', {name: 'Cancel'}));
  fireEvent.click(await draft().findByRole('button', {name: 'Discard changes'}));
  await expectFreshDraft();
  expect(actions.save).not.toHaveBeenCalled();
});
