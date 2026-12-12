import {it,expect,vi,beforeEach} from 'vitest';import {NextRequest} from 'next/server';
const s=vi.hoisted(()=>({ctx:{profile:{id:1,auth_user_id:'synthetic-user'}},permission:vi.fn(),access:vi.fn(),from:vi.fn(),download:vi.fn(),rpc:vi.fn(),claims:vi.fn(),file:{} as Record<string,unknown>,current:{} as Record<string,unknown>}));
vi.mock('@/lib/rbac/check',()=>({getAuthContext:async()=>s.ctx,hasPermission:s.permission}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>({from:s.from,auth:{getClaims:s.claims}})}));
vi.mock('@/lib/supabase/admin',()=>({createAdminClient:()=>({storage:{from:()=>({download:()=>({asStream:async()=>{const r=await s.download();return{data:r.data?.stream()??null,error:r.error};}})})},rpc:s.rpc})}));
vi.mock('@/lib/dms/document-access',()=>({checkDocumentConfidentialityAccess:s.access}));
import {GET} from '@/app/api/dms/file/route';
const request=(tail='fileId=9&disposition=attachment')=>new NextRequest('http://synthetic.invalid/api/dms/file?'+tail);
beforeEach(()=>{vi.clearAllMocks();s.ctx={profile:{id:1,auth_user_id:'synthetic-user'}};s.permission.mockReturnValue(true);s.access.mockResolvedValue({allowed:true});s.file={id:9,document_id:7,version_id:8,storage_bucket:'dms-documents',storage_path:'synthetic.pdf',file_name:'ملف.pdf',mime_type:'application/pdf',file_size_bytes:3,sha256_hash:null};s.current={...s.file};s.from.mockImplementation(()=>{const q:Record<string,unknown>={};for(const m of ['select','eq','is'])q[m]=()=>q;q.single=async()=>({data:s.file,error:null});q.maybeSingle=async()=>({data:s.current,error:null});return q;});s.download.mockResolvedValue({data:new Blob(['abc']),error:null});s.claims.mockResolvedValue({data:{claims:{sub:'synthetic-user',session_id:'synthetic-session'}},error:null});s.rpc.mockResolvedValue({data:{eventId:10,fileId:9,documentId:7,versionId:8},error:null});});
it('serves exact historical bytes only after a verified audit receipt',async()=>{const r=await GET(request());expect(r.status).toBe(200);expect(await r.text()).toBe('abc');expect(r.headers.get('content-disposition')).toContain("filename*=UTF-8''");expect(r.headers.get('cache-control')).toContain('no-store');expect(s.rpc).toHaveBeenCalledWith('f07_record_file_response',expect.objectContaining({p_file:9,p_binding:s.file,p_bytes:3,p_sha:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',p_claims:{sub:'synthetic-user',session_id:'synthetic-session'}}));});
it.each(['fileId=0','fileId=-1','fileId=1.2','fileId=9007199254740992','fileId=9&disposition=other'])('rejects bad input %s',async q=>{const r=await GET(request(q));expect(r.status).toBe(400);expect(r.headers.get('cache-control')).toContain('no-store');expect(s.download).not.toHaveBeenCalled();});
it('does not fetch storage for a denied capability',async()=>{s.permission.mockReturnValue(false);expect((await GET(request())).status).toBe(403);expect(s.download).not.toHaveBeenCalled();});
it.each(['fileId=9', 'fileId=9&disposition=inline'])('does not substitute a download grant for preview access (%s)', async query => {
  s.permission.mockImplementation((_ctx, permission) => permission === 'dms.documents.download');
  const response = await GET(request(query));
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.has('content-disposition')).toBe(false);
  expect(await response.json()).toEqual({error: 'Permission denied: requires dms.documents.preview'});
  expect(s.from).not.toHaveBeenCalled();
  expect(s.download).not.toHaveBeenCalled();
  expect(s.rpc).not.toHaveBeenCalled();
});
it('withholds the inline preview when the document grant is revoked during storage I/O', async () => {
  s.permission.mockImplementation((_ctx, permission) => permission === 'dms.documents.preview');
  s.access.mockResolvedValueOnce({allowed: true}).mockResolvedValueOnce({allowed: false});
  const response = await GET(request('fileId=9&disposition=inline'));
  expect(s.download).toHaveBeenCalledOnce();
  expect(s.access.mock.calls.map(([, id, , permission]) => [id, permission])).toEqual([
    [7, 'dms.documents.preview'], [7, 'dms.documents.preview'],
  ]);
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.has('content-disposition')).toBe(false);
  expect(await response.json()).toEqual({error: 'File access changed. Please retry.'});
  expect(s.rpc).not.toHaveBeenCalled();
});
it('does not fetch bytes for a confidential/cross-company denial',async()=>{s.access.mockResolvedValue({allowed:false});expect((await GET(request())).status).toBe(403);expect(s.download).not.toHaveBeenCalled();});
it('does not record a successful response on storage failure',async()=>{s.download.mockResolvedValue({data:null,error:{message:'PRIVATE'}});const r=await GET(request());expect(r.status).toBe(502);expect(await r.text()).not.toContain('PRIVATE');expect(s.rpc).not.toHaveBeenCalled();});
it('does not return bytes after concurrent binding change',async()=>{s.download.mockImplementation(async()=>{s.current={...s.file,storage_path:'changed'};return {data:new Blob(['abc']),error:null};});expect((await GET(request())).status).toBe(403);expect(s.rpc).not.toHaveBeenCalled();});
it('denies revoked access after storage I/O',async()=>{s.access.mockResolvedValueOnce({allowed:true}).mockResolvedValueOnce({allowed:false});expect((await GET(request())).status).toBe(403);});
it.each([null,{sub:'different'},{}])('never delegates unverified/mismatched claims %j',async claims=>{s.claims.mockResolvedValue({data:{claims},error:null});expect((await GET(request())).status).toBe(403);expect(s.rpc).not.toHaveBeenCalled();});
it.each([null,{eventId:1,fileId:99,documentId:7},{eventId:1,fileId:9,documentId:88},{eventId:null,fileId:9,documentId:7}])('fails closed on malformed or foreign receipt %j',async data=>{s.rpc.mockResolvedValue({data,error:null});const r=await GET(request());expect(r.status).toBe(503);expect(await r.text()).not.toBe('abc');});
it.each([['42501',403],['PT409',409],['XX000',503]])('does not serve bytes on atomic receipt failure %s',async(code,status)=>{s.rpc.mockResolvedValue({data:null,error:{code,message:'PRIVATE'}});const r=await GET(request());expect(r.status).toBe(status);expect(await r.text()).not.toContain('PRIVATE');});
it('a lost receipt response never triggers automatic replay',async()=>{s.rpc.mockRejectedValue(Error('Synthetic response loss'));expect((await GET(request())).status).toBe(500);expect(s.rpc).toHaveBeenCalledTimes(1);});
it.each(['ab','abcd'])('a truncated or oversized storage response %s never becomes a successful file response',async bytes=>{s.download.mockResolvedValue({data:new Blob([bytes]),error:null});expect((await GET(request())).status).toBe(502);expect(s.rpc).not.toHaveBeenCalled();});
it.each([0,-1,52428801,null])('invalid admitted size %s cannot start storage I/O',async size=>{s.file={...s.file,file_size_bytes:size};expect((await GET(request())).status).toBe(502);expect(s.download).not.toHaveBeenCalled();expect(s.rpc).not.toHaveBeenCalled();});
it('portrait preview retains private no-store, inline and nosniff controls with exact byte receipt',async()=>{s.file={...s.file,mime_type:'image/png',file_name:'synthetic.png'};s.current={...s.file};const r=await GET(request('fileId=9&disposition=inline'));expect(r.status).toBe(200);expect(r.headers.get('content-type')).toBe('image/png');expect(r.headers.get('cache-control')).toBe('private, no-store');expect(r.headers.get('x-content-type-options')).toBe('nosniff');expect(r.headers.get('content-disposition')).toMatch(/^inline;/);expect(s.rpc.mock.calls[0][1].p_action).toBe('preview');});
