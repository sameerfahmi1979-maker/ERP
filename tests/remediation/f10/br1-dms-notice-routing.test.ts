import {beforeEach,expect,it,vi} from 'vitest';
import {syntheticAuthContext} from '../../performance/fixtures/auth-context';

const state=vi.hoisted(()=>({rpc:vi.fn(),from:vi.fn(),context:vi.fn(),subjects:vi.fn()}));
vi.mock('@/lib/rbac/check',()=>({getAuthContextForProfileId:state.context}));
vi.mock('@/lib/supabase/admin',()=>({createAdminClient:()=>({rpc:state.rpc,from:state.from})}));
vi.mock('@/server/notification-document-authority',()=>({notificationDocumentSubjectsAllowed:state.subjects}));
import {createAdminClient} from '@/lib/supabase/admin';
import {resolveNotificationRecipients,runNotificationEventBatch,type NotificationEvent} from '@/server/notification-events';

const operation='aaaaaaaa-0000-4000-8000-000000000001';
const event:NotificationEvent={
 id:20,event_key:`dms-br1-renewal:${operation}`,source_table:'dms_document_events',source_id:10,
 event_type:'dms_br1_renewal_committed',actor_id:11,lease_token:'aaaaaaaa-0000-4000-8000-000000000002',
 source_snapshot:{operation_id:operation,document_id:128,renewal_request_id:1,recipient_profile_id:11},
};
const permissions=['notifications.view','dms.documents.view'];
const context={...syntheticAuthContext(permissions,{id:11,owner_company_id:1,branch_id:1}),globalPermissionCodes:[],
 roleAssignments:[{roleId:11,roleCode:'officer',ownerCompanyId:1,branchId:1,permissionCodes:permissions}],
};
const resolve=(options?:{discoverOnly?:boolean;candidateIds?:number[]},notice=event)=>
 resolveNotificationRecipients(notice,createAdminClient(),undefined,options);

beforeEach(()=>{
 vi.clearAllMocks();
 state.rpc.mockResolvedValue({data:true,error:null});
 state.context.mockResolvedValue(context);
 state.subjects.mockResolvedValue(true);
 state.from.mockImplementation(()=>{
  const query={select:()=>query,eq:()=>query,is:()=>query,maybeSingle:()=>Promise.resolve({error:null,data:{
   id:128,owner_user_id:12,created_by:13,submitted_by:14,owning_company_id:1,owning_branch_id:1,
   confidentiality_level:'company',status:'active',is_archived:false,
  }})};
  return query;
 });
});

it('discovers and delivers to the configured officer even when that officer performed the renewal',async()=>{
 expect(await resolve({discoverOnly:true})).toEqual([11]);
 expect(await resolve({candidateIds:[11]})).toEqual([11]);
 expect(state.context).toHaveBeenCalledExactlyOnceWith(11);
 expect(state.subjects).toHaveBeenCalledExactlyOnceWith(context,128);
 expect(state.rpc).toHaveBeenLastCalledWith('f10_br1_renewal_notification_recipient',{p_event:20,p_profile:11});
});

it('holds a mismatched candidate or a revoked recipient without owner fallback',async()=>{
 expect(await resolve({candidateIds:[12]})).toEqual([]);
 state.rpc.mockResolvedValue({data:false,error:null});
 expect(await resolve()).toEqual([]);
 expect(state.context).not.toHaveBeenCalled();
});

it('fails closed when the event carries additional data or an unrelated source table',async()=>{
 expect(await resolve(undefined,{...event,source_snapshot:{...event.source_snapshot,employee_name:'synthetic'}})).toEqual([]);
 expect(await resolve(undefined,{...event,source_table:'dms_review_queue'})).toEqual([]);
 expect(state.rpc).not.toHaveBeenCalled();
});

it('rechecks current linked subjects and retries unavailable authority',async()=>{
 state.subjects.mockResolvedValue(false);
 expect(await resolve()).toEqual([]);
 state.rpc.mockResolvedValue({data:null,error:{code:'57014'}});
 await expect(resolve()).rejects.toThrow('recipient authority unavailable');
});

it('preserves the existing configured filing recipient',async()=>{
 const filed={...event,event_type:'dms_numbered_filing_committed',source_snapshot:{
  operation_id:operation,document_id:128,document_no:'SYNTHETIC-FILE',company_id:1,branch_id:1,
  document_type_id:16,recipient_profile_id:11,connection_id:operation,upload_session_id:2,approve_run_id:3,
 }};
 expect(await resolve(undefined,filed)).toEqual([11]);
 expect(state.rpc).toHaveBeenLastCalledWith('f10_numbered_filing_notification_recipient',{p_event:20,p_profile:11});
});

it('routes an exact Railway EID filing through the existing officer recipient check',async()=>{
 const filed={...event,event_type:'dms_numbered_filing_committed',source_snapshot:{
  operation_id:operation,document_id:128,document_no:'SYNTHETIC-FILE',company_id:1,branch_id:1,
  document_type_id:10,recipient_profile_id:11,enrollment_id:7,upload_session_id:2,approve_run_id:3,
 }};
 expect(await resolve({discoverOnly:true},filed)).toEqual([11]);
 expect(state.rpc).toHaveBeenLastCalledWith('f10_numbered_filing_notification_recipient',{p_event:20,p_profile:11});
 expect(await resolve({candidateIds:[12]},filed)).toEqual([]);
 expect(await resolve({candidateIds:[11]},filed)).toEqual([11]);
 state.subjects.mockResolvedValueOnce(false);
 expect(await resolve({candidateIds:[11]},filed)).toEqual([]);
 state.rpc.mockResolvedValue({data:false,error:null});
 expect(await resolve(undefined,filed)).toEqual([]);
});

it('rejects Railway notices with a different company, branch, document type, or receipt shape',async()=>{
 const snapshot={operation_id:operation,document_id:128,document_no:'SYNTHETIC-FILE',company_id:1,branch_id:1,
  document_type_id:10,recipient_profile_id:11,enrollment_id:7,upload_session_id:2,approve_run_id:3};
 for(const mismatch of [{company_id:2},{branch_id:2},{document_type_id:17},{enrollment_id:undefined},{holder_name:'Synthetic'}]){
  expect(await resolve(undefined,{...event,event_type:'dms_numbered_filing_committed',source_snapshot:{...snapshot,...mismatch}})).toEqual([]);
 }
 expect(state.rpc).not.toHaveBeenCalled();
});

it('preserves the released fleet expiry lease-based routing',async()=>{
 const fleet={...event,id:21,source_table:'fleet_asset_evidence' as const,event_type:'compliance_expiry_day',
  source_snapshot:{t19_policy_id:1}};
 state.rpc.mockResolvedValue({data:[19],error:null});
 const result=await runNotificationEventBatch({
  claim:async()=>[fleet],
  resolve:parsed=>resolveNotificationRecipients(parsed,createAdminClient()),
  plan:async(_parsed,ids)=>ids.map(profile_id=>({profile_id,state:'pending'})),
  record:async(_parsed,profile,allowed)=>({state:profile===19&&allowed?'created':'held'}),
  finish:async()=>true,
 });
 expect(result.results).toEqual([{id:21,outcome:'complete'}]);
 expect(state.rpc).toHaveBeenLastCalledWith('t19_expiry_recipients',{p_event:21,p_lease:fleet.lease_token,p_candidate:19});
});

const standing = {
 route:'dms-four/1',operation_id:operation,standing_revision:4,document_id:128,
 company_id:1,branch_id:1,document_type_id:92,recipient_profile_id:11,
};
const automatedFiling:NotificationEvent={
 ...event,actor_id:13,event_key:`dms-numbered-filing:${operation}`,event_type:'dms_numbered_filing_committed',
 source_snapshot:{...standing,document_no:'SYNTHETIC-FILE',upload_session_id:2,approve_run_id:3},
};
const automatedRenewal:NotificationEvent={
 ...event,actor_id:13,event_key:`dms-standing-renewal:${operation}:7`,
 source_snapshot:{...standing,renewal_request_id:7},
};

it.each([
 [automatedFiling,'f10_numbered_filing_notification_recipient'],
 [automatedRenewal,'f10_br1_renewal_notification_recipient'],
] as const)('routes a standing worker receipt only after current native delivery checks ($1)',async(notice,rpc)=>{
 expect(await resolve({candidateIds:[11]},notice)).toEqual([11]);
 expect(state.rpc).toHaveBeenLastCalledWith(rpc,{p_event:20,p_profile:11});
 expect(state.subjects).toHaveBeenCalledExactlyOnceWith(context,128);
 state.rpc.mockResolvedValue({data:false,error:null});
 expect(await resolve(undefined,notice)).toEqual([]);
 expect(state.context).toHaveBeenCalledTimes(1);
});

it('rejects mismatched or over-disclosing standing receipts before resolving a recipient',async()=>{
 for(const notice of [automatedFiling,automatedRenewal]){
  for(const mismatch of [{route:'dms-four/0'},{standing_revision:0},{document_type_id:null},{holder:'Synthetic'}]){
   expect(await resolve(undefined,{...notice,source_snapshot:{...notice.source_snapshot,...mismatch}})).toEqual([]);
  }
  expect(await resolve(undefined,{...notice,event_key:'another-operation'})).toEqual([]);
  expect(await resolve(undefined,{...notice,actor_id:11})).toEqual([]);
  expect(await resolve({candidateIds:[12]},notice)).toEqual([]);
 }
 expect(state.rpc).not.toHaveBeenCalled();
});

it('rechecks the current document branch and company before delivery',async()=>{
 for(const scope of [{branch_id:2},{company_id:2}]){
  const shifted={...automatedFiling,source_snapshot:{...automatedFiling.source_snapshot,...scope}};
  expect(await resolve({candidateIds:[11]},shifted)).toEqual([]);
 }
 expect(state.subjects).not.toHaveBeenCalled();
});
