import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";

const mocks = vi.hoisted(() => ({
  count: vi.fn(), open: vi.fn(), mark: vi.fn(), create: vi.fn(),
}));
vi.mock("@/server/reads/notifications", () => ({readUnreadNotificationCount: mocks.count}));
vi.mock("@/server/notification-personal-state", () => ({changePersonalNotification: mocks.mark}));
vi.mock("@/lib/supabase/server", () => ({createClient: mocks.create}));
vi.mock("@/lib/rbac/scope", () => ({canUseApplication: (c: AuthContext) => !!c.profile}));
import { activity, notifications, noticeForEvent } from "../v3-activity";

const ctx = {profile: {id: 11}} as AuthContext;
const notice = {
  id: 721, title: "Inspection assigned", message: "EX-072 · Inspect the hydraulic line",
  source_module: "WORKSHOP", notification_code: "WO-721", severity: "warning", source_entity_type:"fleet_assets", source_entity_id:72,
  notification_type: "future-maintenance-assignment", created_at: "2026-04-01T10:00:00Z",
  updated_at: "2026-04-01T10:00:00Z", scheduled_for: "2026-04-01T10:00:00Z",
  recipient_user_id: 11, channel_in_app: true, status: "unread", deleted_at: null,
  action_url: "https://malicious.invalid", recipient_email: "outside@example.test",
};
const query = {
  select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), lte: vi.fn().mockReturnThis(),
  is: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
  range: vi.fn(), maybeSingle: vi.fn(), abortSignal:vi.fn().mockReturnThis(),
};

describe("mobile ERP bell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({from: vi.fn(() => query),rpc:mocks.open});
    query.range.mockResolvedValue({data:[notice]});
    query.maybeSingle.mockResolvedValue({data:notice});
    mocks.count.mockResolvedValue({success:true,data:{count:1}});
    mocks.open.mockResolvedValue({data:"/modules/fleet/72"});
    mocks.mark.mockResolvedValue({success:true});
  });

  it("surfaces a new compatible event on Home without a module-specific handler", async () => {
    const result=await activity(ctx);
    expect(result).toMatchObject({unread:1,warnings:[],recent:[{
      title:notice.title,summary:notice.message,target:{kind:"notification",notificationId:721},
    }]});
    expect(query.eq).toHaveBeenCalledWith("recipient_user_id",11);
    expect(JSON.stringify(result)).not.toMatch(/malicious|outside@/);
    expect(mocks.mark).not.toHaveBeenCalled();
  });
  it("returns a bounded, deduplicated page of active events, with no destination until tap",async()=>{
    query.range.mockResolvedValueOnce({data:Array.from({length:26},(_,i)=>({...notice,id:i+1}))});
    const page=await notifications(ctx,{page:2});
    expect(query.range).toHaveBeenCalledWith(25,50);
    expect(page).toMatchObject({more:true});
    expect("items" in page && page.items).toHaveLength(25);
    expect(JSON.stringify(page)).not.toMatch(/malicious|source_entity_id|outside@/);
    query.range.mockResolvedValueOnce({data:[notice,notice]});
    await expect(notifications(ctx,{page:1})).rejects.toThrow("Duplicate notifications");
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it("does not treat changed or suppressed events as successful reads",async()=>{
    query.maybeSingle.mockResolvedValueOnce({data:{...notice,status:"dismissed"}});
    expect(await notifications(ctx,{notificationId:721,markRead:true})).toMatchObject({unavailable:true});
    expect(mocks.mark).not.toHaveBeenCalled();
    mocks.mark.mockResolvedValueOnce({success:false});
    expect(await notifications(ctx,{notificationId:721,markRead:true})).toMatchObject({unavailable:true});
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it("keeps partial failures distinct from an empty list", async () => {
    mocks.count.mockRejectedValueOnce(Error("offline"));
    const failed = await activity(ctx);
    expect(failed.warnings).not.toHaveLength(0);
    expect(failed.unread).toBeNull();
    query.range.mockResolvedValueOnce({error:{}});
    expect((await activity(ctx)).warnings).not.toHaveLength(0);
  });
  it("projects a legacy F10 approval with only the recipient-visible sender and document number",async()=>{
    const legacy={...notice,source_module:"DMS",notification_code:"F10_EVENT_828_USER_11",
      notification_type:"approval_submitted",source_entity_type:"dms_documents",source_entity_id:72,
      created_by:44,title:"ERP task updated",message:"A task may need your attention. Open the ERP to review its current state and permitted actions."};
    query.range.mockResolvedValueOnce({data:[legacy]});
    const names={...query,range:vi.fn().mockResolvedValue({data:[{id:44,full_name:"Saif Ali"}]})};
    const documents={...query,range:vi.fn().mockResolvedValue({data:[{id:72,document_no:"DMS-2026-000072",title:"private title"}]})};
    mocks.create.mockResolvedValue({from:(table:string)=>table==="user_profiles"?names:table==="dms_documents"?documents:query});
    const result=await notifications(ctx,{page:1});
    expect(result).toMatchObject({items:[{sender:"Saif Ali",reference:"DMS-2026-000072",title:"Document submitted for approval"}]});
    expect(JSON.stringify(result)).not.toMatch(/F10_EVENT|private title|malicious|outside@/);
    names.range.mockResolvedValueOnce({data:[{id:24,full_name:"Wrong actor"}]});
    documents.range.mockResolvedValueOnce({error:{code:"42501"}});
    query.maybeSingle.mockResolvedValueOnce({data:legacy});
    const event=await noticeForEvent(11,721);
    expect(event).toMatchObject({sender:"",reference:"",title:"Document submitted for approval"});
    expect(JSON.stringify(event)).not.toMatch(/Wrong actor|000072|F10_EVENT/);
  });
  it("refuses disclosures to another recipient and rows no longer deliverable", async () => {
    for(const change of [{recipient_user_id:12},{channel_in_app:false},{deleted_at:"2026-12-01"},
      {status:"archived"},{scheduled_for:"2200-01-01T00:00:00Z"},{id:722}]) {
      query.maybeSingle.mockResolvedValueOnce({data:{...notice,...change}});
      expect(await noticeForEvent(11,721)).toBeNull();
    }
  });
  it("only returns a newly authorized record path when opened, without any provider secrets", async () => {
    const response=await notifications(ctx,{notificationId:721,markRead:false});
    expect(response).toMatchObject({path:"/modules/fleet/72"});
    expect(JSON.stringify(response)).not.toMatch(/malicious|private|outside@/);
    expect(mocks.mark).not.toHaveBeenCalled();
    expect(mocks.open).toHaveBeenCalledWith("f10_notification_target",{source_type:"fleet_assets",source_id:72});
    mocks.open.mockResolvedValueOnce({data:"//malicious.invalid"});
    expect(await notifications(ctx,{notificationId:721,markRead:false})).toMatchObject({path:null});
    mocks.open.mockResolvedValueOnce({error:{code:"42501"}});
    expect(await notifications(ctx,{notificationId:721,markRead:false})).toMatchObject({path:null});
  });
  it("uses the same personal read transition as web with no task mutation",async()=>{
    expect(await notifications(ctx,{notificationId:721,markRead:true})).toMatchObject({read:true});
    expect(mocks.mark).toHaveBeenCalledWith(721,"read");
    expect(mocks.open).not.toHaveBeenCalled();
    expect(await notifications({} as AuthContext,{notificationId:721,markRead:true})).toMatchObject({unavailable:true});
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });
  it("resolves a linked push from its own authorized leave source without acknowledging it",async()=>{
    const leave={...notice,source_entity_type:"employee_leave_requests",source_entity_id:806};
    const path="/admin/hr/employees/record/37?task=leave&task_id=806";
    query.maybeSingle.mockResolvedValueOnce({data:{...leave,recipient_user_id:13}});
    expect(await noticeForEvent(11,721,true)).toBeNull();
    expect(mocks.open).not.toHaveBeenCalled();
    query.maybeSingle.mockResolvedValueOnce({data:leave});
    mocks.open.mockResolvedValueOnce({data:path});
    expect(await noticeForEvent(11,721,true)).toMatchObject({notificationId:721,path});
    expect(mocks.open).toHaveBeenCalledWith("f10_notification_target",{source_type:"employee_leave_requests",source_id:806});
    query.maybeSingle.mockResolvedValueOnce({data:leave});
    mocks.open.mockRejectedValueOnce(Error("unavailable"));
    expect(await noticeForEvent(11,721,true)).toMatchObject({notificationId:721,path:null});
    expect(mocks.mark).not.toHaveBeenCalled();
  });
});
