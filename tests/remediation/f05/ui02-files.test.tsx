// @vitest-environment jsdom
import './setup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';
import { DmsDocumentFilesSection } from '@/features/dms/documents/sections/dms-document-files-section';
import { DmsDocumentVersionsSection } from '@/features/dms/documents/sections/dms-document-versions-section';
import type { ReactNode } from 'react';
const mocks=vi.hoisted(()=>({files:vi.fn(),preview:vi.fn(),versions:vi.fn(),remove:vi.fn(),ocr:vi.fn()}));
// Component acceptance keeps the same read outcomes; transport itself is tested in P04.
vi.mock('@/features/dms/documents/section-read',()=>({readDmsSection:(kind:string,args:unknown[])=>{const readers={getDmsDocumentFiles:mocks.files,getDmsDocumentVersions:mocks.versions};const read=readers[kind as keyof typeof readers];if(!read)throw Error('Unexpected reader '+kind);return read(...args);}}));
vi.mock('@/server/actions/dms/document-files',()=>({getDmsDocumentFiles:mocks.files,getDmsDocumentFileSignedUrl:mocks.preview,adminDeleteDmsDocumentFile:mocks.remove,getDmsDocumentVersions:mocks.versions,setDmsDocumentCurrentVersion:vi.fn(),unlinkDmsDocumentVersion:vi.fn()}));
vi.mock('@/server/actions/dms/ocr',()=>({triggerDmsOcrForFile:mocks.ocr}));
vi.mock('@/features/dms/documents/sections/dms-link-version-dialog',()=>({DmsLinkVersionDialog:()=>null}));
vi.mock('@/features/dms/documents/sections/dms-document-preparation-panel',()=>({DmsDocumentPreparationPanel:({canRun,selectedFileId}: {canRun:boolean;selectedFileId:number})=>canRun?<button data-file-id={selectedFileId}>Run AI Pipeline</button>:null}));
const file={id:10,document_id:1,version_id:2,file_name:'Synthetic file.pdf',mime_type:'application/pdf',file_size_bytes:100,file_role:'primary',integrity_status:'pending',ocr_status:'not_started',created_at:'2026-09-30T12:00:00Z'};
const clients:QueryClient[]=[];
function mount(children:ReactNode){const client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});clients.push(client);return render(<FluentProvider theme={webLightTheme}><QueryClientProvider client={client}>{children}</QueryClientProvider></FluentProvider>);}
beforeEach(()=>{vi.clearAllMocks();mocks.files.mockResolvedValue({success:true,data:[file]});mocks.preview.mockResolvedValue({success:true,data:{signedUrl:'/synthetic-preview'}});mocks.versions.mockResolvedValue({success:true,data:[{id:2,version_number:1,is_current:true,created_at:file.created_at}]});});
afterEach(()=>{cleanup();clients.splice(0).forEach(c=>c.clear());});
it('preview can close and reopen; missing download capability hides both table and panel buttons',async()=>{
 mount(<DmsDocumentFilesSection documentId={1} canPreview canDownload={false}/>);await screen.findByTitle('Synthetic file.pdf');expect(screen.queryByRole('button',{name:'Download',exact:true})).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Close preview'}));await waitFor(()=>expect(screen.queryByTitle('Synthetic file.pdf')).toBeNull());fireEvent.click(screen.getByRole('button',{name:'Preview',exact:true}));await screen.findByTitle('Synthetic file.pdf');
});
it('default no-capability display does not request preview or expose file actions',async()=>{mount(<DmsDocumentFilesSection documentId={1}/>);await screen.findByText('Synthetic file.pdf');expect(mocks.preview).not.toHaveBeenCalled();expect(screen.queryByRole('button',{name:'Download',exact:true})).toBeNull();expect(screen.queryByRole('button',{name:'Preview',exact:true})).toBeNull();});
it('puts the AI pipeline button inside the opened original preview and removes it when closed',async()=>{
 mocks.files.mockResolvedValue({success:true,data:[{...file,file_role:'original'}]});
 mount(<DmsDocumentFilesSection documentId={1} canPreview canRunAi/>);
 const action=await screen.findByRole('button',{name:'Run AI Pipeline'});
 expect(action.getAttribute('data-file-id')).toBe('10');expect(screen.getAllByRole('button',{name:'Run AI Pipeline'})).toHaveLength(1);
 expect(action.parentElement?.querySelector('[aria-label="Close preview"]')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Close preview'}));await waitFor(()=>expect(screen.queryByRole('button',{name:'Run AI Pipeline'})).toBeNull());
});
it.each([false,true])('does not offer pipeline for unauthorized users or attachments (authorized=%s)',async authorized=>{
 mocks.files.mockResolvedValue({success:true,data:[{...file,file_role:authorized?'attachment':'original'}]});
 mount(<DmsDocumentFilesSection documentId={1} canPreview canRunAi={authorized}/>);await screen.findByTitle('Synthetic file.pdf');
 expect(screen.queryByRole('button',{name:'Run AI Pipeline'})).toBeNull();
});
it('failed file reads are retryable errors, not no-files states',async()=>{mocks.files.mockResolvedValueOnce({success:false,error:'private backend detail'});mount(<DmsDocumentFilesSection documentId={1}/>);await screen.findByText('Could not load document files.');expect(screen.queryByText('No files attached')).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Retry'}));await screen.findByText('Synthetic file.pdf');expect(screen.queryByText('private backend detail')).toBeNull();});
it('preview denial does not suggest an unauthorized download',async()=>{mocks.preview.mockResolvedValue({success:false,error:'restricted'});mount(<DmsDocumentFilesSection documentId={1} canPreview/>);await screen.findByText(/Preview could not be loaded/);expect(screen.queryByRole('button',{name:/Download/})).toBeNull();expect(document.querySelector('iframe')).toBeNull();});
it('recovers a preview opened across a deployment from the protected GET without replacing a draft', async () => {
  mocks.preview.mockRejectedValue(new UnrecognizedActionError('Synthetic old action reference'));
  mount(<><input aria-label="Unsaved note"/><DmsDocumentFilesSection documentId={1} canPreview/></>);
  const draft = screen.getByRole('textbox', {name: 'Unsaved note'}) as HTMLInputElement;
  fireEvent.change(draft, {target: {value: 'Keep my draft'}});
  const protectedUrl = '/api/dms/file?fileId=10&disposition=inline';
  expect((await screen.findByTitle('Synthetic file.pdf')).getAttribute('src')).toBe(protectedUrl);
  fireEvent.click(screen.getByRole('button', {name:'Close preview'}));
  expect(document.querySelector('iframe')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name:'Preview'}));
  expect((await screen.findByTitle('Synthetic file.pdf')).getAttribute('src')).toBe(protectedUrl);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', {name:/Download/})).toBeNull();
  expect(screen.getByDisplayValue('Keep my draft')).toBe(draft);
  expect(mocks.ocr).not.toHaveBeenCalled();
});
it('keeps an ordinary preflight error out of the inline path even if its text resembles a release mismatch', async () => {
  mocks.preview.mockRejectedValue(new Error('Server Action unavailable.'));
  mount(<DmsDocumentFilesSection documentId={1} canPreview/>);
  await screen.findByText(/Preview could not be loaded/);
  expect(document.querySelector('iframe')).toBeNull();
});
it('embedded files retain their permitted data without a main-list toolbar or additional reads',async()=>{mount(<DmsDocumentFilesSection documentId={1}/>);await screen.findByText('Synthetic file.pdf');expect(screen.queryByRole('button',{name:'Edit filters'})).toBeNull();expect(screen.queryByRole('button',{name:'Edit columns'})).toBeNull();expect(screen.queryByRole('textbox',{name:/Search/})).toBeNull();expect(screen.getAllByText('Synthetic file.pdf')).toHaveLength(1);expect(mocks.files).toHaveBeenCalledOnce();});
it('versions respect separate preview and download capabilities',async()=>{mount(<DmsDocumentVersionsSection documentId={1} canUpload={false} canPreview canDownload={false}/>);await screen.findByText('Synthetic file.pdf');expect(screen.getByRole('button',{name:'Preview'})).toBeTruthy();expect(screen.queryByRole('button',{name:'Download'})).toBeNull();expect(screen.queryByRole('button',{name:'Link New Version'})).toBeNull();});
it('version file read failure cannot claim that a version has no files',async()=>{mocks.files.mockRejectedValue(new Error('private'));mount(<DmsDocumentVersionsSection documentId={1}/>);await screen.findByText('Could not load document versions and files.');expect(screen.queryByText('No files in this version')).toBeNull();});
