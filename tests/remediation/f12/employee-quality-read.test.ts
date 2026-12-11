import {beforeEach,expect,it,vi}from 'vitest';
import {createClient as createSdk}from '@supabase/supabase-js';
import {syntheticAuthContext}from '../../performance/fixtures/auth-context';
const m=vi.hoisted(()=>({client:vi.fn(),auth:vi.fn(),reply:{data:[] as unknown[],count:0 as number|null,error:null as unknown}}));
vi.mock('@/lib/supabase/server',()=>({createClient:m.client}));
vi.mock('@/server/reads/read-context',()=>({getReadAuthContext:m.auth}));
import {readEmployees}from '@/server/reads/employees';
const auth=syntheticAuthContext(['hr.employees.view']);
let q:Record<string,ReturnType<typeof vi.fn>>;
beforeEach(()=>{vi.resetAllMocks();q={};for(const method of ['select','is','eq','or','order','range'])q[method]=vi.fn(()=>q);Object.assign(q,{then:(resolve:(x:unknown)=>unknown)=>Promise.resolve(m.reply).then(resolve)});m.client.mockResolvedValue({from:vi.fn(()=>q)});m.auth.mockResolvedValue(auth);m.reply={data:[],count:0,error:null};});
it('legacy quality filter preserves exact totals, stable paging, company and branch',async()=>{expect((await readEmployees({quality:'legacy-category',ownerCompanyId:3,branchId:4,page:2,pageSize:25})).success).toBe(true);expect(q.is).toHaveBeenCalledWith('employee_category_id',null);expect(q.eq).toHaveBeenCalledWith('owner_company_id',3);expect(q.eq).toHaveBeenCalledWith('branch_id',4);expect(q.select.mock.calls[0][1]).toEqual({count:'exact'});expect(q.range).toHaveBeenCalledWith(25,49);expect(q.order).toHaveBeenLastCalledWith('id',{ascending:true});});
it('search and missing contact combine with AND, never widen employer scope',async()=>{await readEmployees({search:'Synthetic',quality:'missing-emergency',ownerCompanyId:3});expect(q.or).toHaveBeenCalledOnce();expect(q.or.mock.calls[0][0]).toMatch(/^and\(or\(employee_code\.ilike\./);expect(q.or.mock.calls[0][0]).toContain('),or(emergency_contact_name.is.null');expect(q.eq).toHaveBeenCalledWith('owner_company_id',3);});
it('an unsupported quality filter fails before the query',async()=>{expect((await readEmployees({quality:'repair-all'}as never)).success).toBe(false);expect(m.client).not.toHaveBeenCalled();});
it('revoked access cannot inspect data quality',async()=>{m.auth.mockResolvedValue(syntheticAuthContext([]));expect((await readEmployees({quality:'legacy-category'})).success).toBe(false);expect(m.client).not.toHaveBeenCalled();});
it('failed count/data is never a confirmed empty quality list',async()=>{m.reply.count=null;expect((await readEmployees({quality:'legacy-category'})).success).toBe(false);});
it('a partial response is not presented as a complete quality page',async()=>{m.reply.count=2;m.reply.data=[{id:1}];expect((await readEmployees({quality:'legacy-category'})).success).toBe(false);});
it('actual SDK serializes one AND logic tree and separate scope filters, with no network',async()=>{let url!:URL;const fetch=vi.fn(async(input:RequestInfo|URL)=>{url=new URL(String(input));return new Response('[]',{status:200,headers:{'content-type':'application/json','content-range':'*/0'}});});m.client.mockResolvedValue(createSdk('http://synthetic.invalid','synthetic-public-key',{global:{fetch},auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}));const result=await readEmployees({search:'Synthetic',quality:'missing-emergency',ownerCompanyId:3,branchId:4});expect(result.success).toBe(true);expect(fetch).toHaveBeenCalledOnce();expect(url.searchParams.getAll('or')).toHaveLength(1);expect(url.searchParams.get('or')).toMatch(/^\(and\(or\(/);expect(url.searchParams.get('owner_company_id')).toBe('eq.3');expect(url.searchParams.get('branch_id')).toBe('eq.4');expect(url.searchParams.get('select')).not.toContain('blood_group');});

it('selects only displayed cells, archive revision and server-side scope for the web register',async()=>{
 const visibleRow={id:1,employee_code:'SYN-1',full_name_en:'Synthetic',full_name_ar:null,employee_status:'active',workspace_revision:1,
  nationality:null,owner_company:null,department:null,designation:null};
 m.reply={data:[{...visibleRow,owner_company_id:3,branch_id:4}],count:1,error:null};
 const result=await readEmployees({search:'Synthetic',quality:'missing-emergency'});
 const [projection] = q.select.mock.calls[0];
 expect(projection).toBe('id,employee_code,full_name_en,full_name_ar,employee_status,workspace_revision,owner_company_id,branch_id,nationality:countries(name_en),owner_company:owner_companies!employees_owner_company_id_fkey(company_code),department:departments(department_name_en),designation:designations(designation_name_en)');
 expect(result.data?.rows).toEqual([{...visibleRow,actions:{edit:false,archive:false}}]);
 expect(q.or.mock.calls[0][0]).toContain('personal_email.ilike.');
 expect(q.or.mock.calls[0][0]).toContain('emergency_contact_name.is.null');
});
