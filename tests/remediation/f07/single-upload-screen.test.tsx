// @vitest-environment jsdom
// In-process Inbox orchestration. Not a browser/device acceptance journey.
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import type {ComponentProps, ReactNode} from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createWorkspaceDraftStore} from '@/lib/workspace/workspace-draft-store';

type DropzoneProps = ComponentProps<typeof import('@/features/dms/upload/dms-upload-dropzone').DmsUploadDropzone>;
type ComboboxProps = ComponentProps<typeof import('@/components/erp/combobox').ERPCombobox>;
type SessionTableMockProps = {
  onCancel: (upload: typeof session & { original_filename: string }) => void;
  onVerify?: (id: number) => void;
  verificationBusy?: boolean;
  isSubmitting?: boolean;
};
const m=vi.hoisted(()=>({store:null as ReturnType<typeof createWorkspaceDraftStore>|null,readOwner:null as unknown,live:true,
 choices:vi.fn(),single:vi.fn(),complete:vi.fn(),ack:vi.fn(),upload:vi.fn(),success:vi.fn(),cancel:vi.fn()}));
vi.mock('@/components/workspace/workspace-draft-provider',()=>({useWorkspaceDraftStoreContext:()=>m.store}));
vi.mock('@/hooks/use-workspace-form-owner',()=>({useWorkspaceFormOwner:()=>({id:'synthetic-inbox'})}));
vi.mock('@/components/layout/read-cache-boundary',()=>({useReadCacheOwner:()=>m.readOwner}));
vi.mock('@/hooks/use-dms-batch-admission',()=>({useDmsBatchAdmission:()=>({busy:false})}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:vi.fn(),refresh:vi.fn()})}));
vi.mock('sonner',()=>({toast:{success:m.success,error:vi.fn(),info:vi.fn()}}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>({storage:{from:()=>({uploadToSignedUrl:m.upload})}})}));
vi.mock('@/server/actions/dms/ai-intake',()=>({startAiIntakeFromUploadSession:vi.fn()}));
vi.mock('@/server/actions/dms/upload-sessions',()=>({createDmsUploadSession:m.single,completeDmsTempUpload:m.complete,acknowledgeDmsSingleUpload:m.ack,cancelDmsUploadSession:m.cancel}));
vi.mock('@/features/dms/documents/section-read-boundary',()=>({DmsReadReady:({children}:{children:ReactNode})=>children}));
vi.mock('@/features/dms/admin/dms-admin-file-storage-panel',()=>({DmsAdminFileStoragePanel:()=>null}));
vi.mock('@/features/dms/upload/dms-create-document-from-upload-dialog',()=>({DmsCreateDocumentFromUploadDialog:()=>null}));
vi.mock('@/features/dms/upload/dms-duplicate-warning-panel',()=>({DmsDuplicateWarningPanel:()=>null}));
vi.mock('@/features/dms/upload/dms-upload-attach-dialog',()=>({DmsUploadAttachDialog:()=>null}));
vi.mock('@/features/dms/upload/dms-upload-cleanup-panel',()=>({DmsUploadCleanupPanel:()=>null}));
vi.mock('@/features/dms/upload/dms-upload-session-table',()=>({DmsUploadSessionTable:({onCancel,onVerify,verificationBusy,isSubmitting}:SessionTableMockProps)=><>
  <button disabled={isSubmitting} onClick={()=>onCancel({...session,original_filename:'Synthetic passport.pdf'})}>Discard synthetic upload</button>
  {onVerify && <button disabled={verificationBusy || isSubmitting} onClick={()=>onVerify(session.id)}>Retry stored verification</button>}
</>}));
vi.mock('@/features/dms/upload/dms-upload-dropzone',()=>({DmsUploadDropzone:({onFileSelected,disabled}:DropzoneProps)=><input aria-label="Synthetic upload" disabled={disabled} type="file" onChange={e=>{const file=e.target.files![0];void onFileSelected({file,original_filename:file.name,mime_type:'application/pdf',file_size_bytes:file.size,sha256_hash:'a'.repeat(64)});}}/>}));
vi.mock('@/server/actions/dms/upload-scope',()=>({readDmsUploadScopes:m.choices}));
vi.mock('@/components/erp/combobox',()=>({ERPCombobox:({ariaLabel,value,options,disabled,onValueChange}:ComboboxProps)=><select aria-label={ariaLabel} value={value??''} disabled={disabled} onChange={e=>onValueChange(e.target.value)}><option value="">Choose</option>{options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>}));
import {DmsUploadInboxPageClient} from '@/features/dms/upload/dms-upload-inbox-page-client';
const authUserId='a7000000-0000-4000-8000-000000000001',path='sessions/SYNTHETIC/synthetic.pdf';
const session={id:7010,session_code:'SYNTHETIC',mime_type:'application/pdf',file_size_bytes:1,status:'uploaded'};
const admission={success:true,data:{session,path,token:'synthetic-token',signedUrl:'http://127.0.0.1/synthetic',isDuplicate:false,uploadRequired:true}};
beforeEach(()=>{vi.resetAllMocks();m.live=true;m.store=createWorkspaceDraftStore();m.readOwner={identity:{authUserId,scopeVersion:'synthetic'},isLive:()=>m.live,admits:()=>m.live};m.choices.mockResolvedValue({success:true,rows:[{companyId:7002,branchId:null,label:'Synthetic company'}],hasMore:false});m.single.mockResolvedValue(admission);m.upload.mockResolvedValue({error:null});m.complete.mockResolvedValue({success:true,data:session});m.ack.mockResolvedValue({success:true});});
afterEach(cleanup);
const mountRaw=()=>render(<QueryClientProvider client={new QueryClient()}><DmsUploadInboxPageClient initialSessions={[]} documents={[]} documentTypes={[]}/></QueryClientProvider>);
const mount=async()=>{const r=mountRaw();await screen.findByRole('option',{name:'Synthetic company'});fireEvent.change(screen.getByRole('combobox'),{target:{value:'7002:0'}});return r;};
const select=(name='synthetic.pdf')=>fireEvent.change(screen.getByLabelText('Synthetic upload'),{target:{files:[new File(['x'],name,{type:''})]}});
it('single generic-MIME files use a canonical body and acknowledge only after byte verification',async()=>{await mount();select();await waitFor(()=>expect(m.success).toHaveBeenCalled());expect(m.upload.mock.calls[0][2]).toMatchObject({type:'application/pdf',size:1});expect(m.complete.mock.invocationCallOrder[0]).toBeLessThan(m.ack.mock.invocationCallOrder[0]);expect(m.ack.mock.invocationCallOrder[0]).toBeLessThan(m.success.mock.invocationCallOrder[0]);expect(m.store!.getDraft('draft:tab:synthetic-inbox:f07-single-upload:null')).toBeUndefined();});
it('a lost admission reply retains the original operation for exact reselection',async()=>{m.single.mockRejectedValueOnce(Error('lost')).mockResolvedValue(admission);await mount();select();await waitFor(()=>expect(screen.getByText(/outcome is unconfirmed/)).toBeTruthy());const original=m.single.mock.calls[0][1];select();await waitFor(()=>expect(m.success).toHaveBeenCalled());expect(m.single.mock.calls[1][1]).toEqual(original);expect(m.upload).toHaveBeenCalledTimes(1);});
it('server-discovered reload recovery is retained before replaying its original operation',async()=>{const recovery={version:1,operationId:'d7000000-0000-4000-8000-000000000001',authUserId,metadata:{original_filename:'synthetic.pdf',mime_type:'application/pdf',file_size_bytes:1,sha256_hash:'a'.repeat(64)},context:null,scope:{companyId:7002,branchId:null}};m.single.mockResolvedValueOnce({success:false,uncertain:true,recovery}).mockResolvedValue({...admission,data:{...admission.data,uploadRequired:false}});await mount();select();await waitFor(()=>expect(m.success).toHaveBeenCalled());expect(m.single.mock.calls[1][1]).toEqual({operationId:recovery.operationId,authUserId});expect(m.upload).not.toHaveBeenCalled();expect(m.ack.mock.calls[0][0]).toEqual(recovery);});
it('verifies the original stored object after an unconfirmed transfer response',async()=>{
 m.upload.mockResolvedValueOnce({error:{message:'Synthetic response lost'}});
 await mount();select();await waitFor(()=>expect(m.success).toHaveBeenCalled());
 expect(m.complete).toHaveBeenCalledWith(session.id);expect(m.ack).toHaveBeenCalledTimes(1);
 expect(m.upload).toHaveBeenCalledTimes(1);expect(m.single).toHaveBeenCalledTimes(1);
});
it('retains the operation and asks for the original file when transfer and verification both fail',async()=>{
 m.upload.mockRejectedValueOnce(Error('Synthetic connection lost'));
 m.complete.mockResolvedValueOnce({success:false,error:'Synthetic object missing'});
 await mount();select();await screen.findByText(/reselect the exact original file to resume/i);
 expect(m.complete).toHaveBeenCalledWith(session.id);expect(m.ack).not.toHaveBeenCalled();
 expect(m.store!.getDraft('draft:tab:synthetic-inbox:f07-single-upload:null')?.request).toContain(m.single.mock.calls[0][1].operationId);
});
it('late replies after owner retirement cannot upload, acknowledge or report success',async()=>{let finish!:(v:unknown)=>void;m.single.mockImplementation(()=>new Promise(r=>{finish=r;}));await mount();select();await waitFor(()=>expect(m.single).toHaveBeenCalled());m.live=false;await act(async()=>finish(admission));expect(m.upload).not.toHaveBeenCalled();expect(m.ack).not.toHaveBeenCalled();expect(m.success).not.toHaveBeenCalled();});
it('lost acknowledgment does not clear retention or require another upload',async()=>{m.ack.mockResolvedValueOnce({success:false,uncertain:true,error:'Synthetic acknowledgment pending'}).mockResolvedValue({success:true});await mount();select();await waitFor(()=>expect(screen.getByText(/acknowledgment pending/)).toBeTruthy());const original=m.single.mock.calls[0][1];m.single.mockResolvedValue({...admission,data:{...admission.data,uploadRequired:false}});select();await waitFor(()=>expect(m.success).toHaveBeenCalled());expect(m.single.mock.calls[1][1]).toEqual(original);expect(m.upload).toHaveBeenCalledTimes(1);});
it('only an exact server-confirmed cancellation releases the old retained request',async()=>{m.single.mockImplementationOnce(async(_input,contract)=>({success:false,cancelled:{operationId:contract.operationId,sessionId:7010,retained:true},error:'Original cancelled'})).mockResolvedValue(admission);await mount();select();await waitFor(()=>expect(screen.getByText(/Original cancelled/)).toBeTruthy());const original=m.single.mock.calls[0][1].operationId;select('new.pdf');await waitFor(()=>expect(m.success).toHaveBeenCalled());expect(m.single.mock.calls[1][1].operationId).not.toBe(original);});

it('requires owning company before admitting a general file and sends no false record origin',async()=>{mountRaw();await screen.findByRole('option',{name:'Synthetic company'});expect((screen.getByLabelText('Synthetic upload') as HTMLInputElement).disabled).toBe(true);expect(m.single).not.toHaveBeenCalled();fireEvent.change(screen.getByRole('combobox'),{target:{value:'7002:0'}});select();await waitFor(()=>expect(m.success).toHaveBeenCalled());expect(m.single.mock.calls[0][0]).toMatchObject({scope:{companyId:7002,branchId:null}});expect(m.single.mock.calls[0][0].context).toBeFalsy();});

it('resumes a retained upload by session ID without admission or another file transfer', async () => {
  mountRaw();
  fireEvent.click(screen.getByRole('button', {name:'Retry stored verification'}));
  await waitFor(() => expect(m.success).toHaveBeenCalled());
  expect(m.complete.mock.calls).toEqual([[session.id]]);
  expect(m.single).not.toHaveBeenCalled();
  expect(m.upload).not.toHaveBeenCalled();
  expect(m.ack).not.toHaveBeenCalled();
  expect(screen.getByRole('button', {name:'Create Manually'})).toBeTruthy();
});

it('does not start file admission while stored-file verification is pending', async () => {
  let finish!: (result: unknown) => void;
  m.complete.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  fireEvent.click(screen.getByRole('button', {name:'Retry stored verification'}));
  expect((screen.getByLabelText('Synthetic upload') as HTMLInputElement).disabled).toBe(true);
  select();
  expect(m.single).not.toHaveBeenCalled();
  expect(m.complete).toHaveBeenCalledOnce();
  await act(async () => finish({success:false,error:'Synthetic verification pending'}));
  expect((screen.getByLabelText('Synthetic upload') as HTMLInputElement).disabled).toBe(false);
  select();
  await waitFor(() => expect(m.success).toHaveBeenCalled());
  expect(m.single).toHaveBeenCalledOnce();
});

it('late stored verification cannot update an owner that has retired', async () => {
  let finish!: (result: unknown) => void;
  m.complete.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mountRaw();
  fireEvent.click(screen.getByRole('button', {name:'Retry stored verification'}));
  expect(m.complete).toHaveBeenCalledWith(session.id);
  m.live = false;
  await act(async () => finish({success:true,data:session}));
  expect(m.success).not.toHaveBeenCalled();
  expect(screen.queryByRole('button',{name:'Create Manually'})).toBeNull();
});

it('Inbox discard needs explicit confirmation and keeps an uncertain request retryable',async()=>{
 await mount();m.cancel.mockResolvedValueOnce({success:false,uncertain:true,error:'Unconfirmed'}).mockResolvedValue({success:true});
 fireEvent.click(screen.getByRole('button',{name:'Discard synthetic upload'}));
 expect(screen.getByRole('alertdialog').textContent).toContain('Synthetic passport.pdf');expect(m.cancel).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'Keep upload'}));expect(m.cancel).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole('button',{name:'Discard synthetic upload'}));fireEvent.click(screen.getByRole('button',{name:'Discard upload'}));
 await waitFor(()=>expect(m.cancel).toHaveBeenCalledTimes(1));await waitFor(()=>expect(screen.getByRole('button',{name:'Discard upload'}).hasAttribute('disabled')).toBe(false));
 expect(screen.getByRole('alertdialog')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Discard upload'}));
 await waitFor(()=>expect(screen.queryByRole('alertdialog')).toBeNull());expect(m.cancel.mock.calls).toEqual([[session.id],[session.id]]);
 expect(m.success).toHaveBeenCalledWith(expect.stringContaining('Files and history are retained'));
});

it("view-only Inbox skips the protected upload scope picker and verification", () => {
  render(<QueryClientProvider client={new QueryClient()}><DmsUploadInboxPageClient
    initialSessions={[]} documents={[]} canUpload={false} canStartAi={false} canAttach={false} />
  </QueryClientProvider>);
  expect(screen.getByText("Upload Sessions")).toBeTruthy();
  expect(screen.queryByLabelText("Synthetic upload")).toBeNull();
  expect(screen.queryByText("Retry stored verification")).toBeNull();
  expect(m.choices).not.toHaveBeenCalled();
});

it("upload-only Inbox verifies the file without mounting the session list or offering a forbidden document read", async () => {
  render(<QueryClientProvider client={new QueryClient()}><DmsUploadInboxPageClient
    initialSessions={[]} documents={[]} canViewInbox={false} canStartAi={false} autoStartEnabled />
  </QueryClientProvider>);
  expect(screen.queryByText("Upload Sessions")).toBeNull();
  await screen.findByRole("option", { name: "Synthetic company" });
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "7002:0" } });
  select();
  expect(await screen.findByText("Upload verified")).toBeTruthy();
  expect(screen.queryByText("Create Manually")).toBeNull();
  expect(screen.queryByText("Upload & AI Fill")).toBeNull();
  expect(m.ack).toHaveBeenCalledOnce();
});
