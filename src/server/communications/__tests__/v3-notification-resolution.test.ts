import { beforeEach,describe,expect,it,vi } from "vitest";
import { dispatchNotifications } from "../notifications";

const m=vi.hoisted(()=>({admit:vi.fn(),resolve:vi.fn(),notice:vi.fn()}));
vi.mock("../http",()=>({
  admitOperation:m.admit, userRpc:m.resolve, rpcFailure:vi.fn(),
  CommunicationHttpError:class extends Error {},
}));
vi.mock("@/server/mobile/v3-activity",()=>({noticeForEvent:m.notice}));
vi.mock("../continuous-notification-worker",()=>({continuousPushReady:vi.fn()}));
vi.mock("../notifications-provider",()=>({controlPushConfigured:vi.fn(),pushConfigured:vi.fn()}));

const eventId="214806d3-94fb-4f66-b529-923eb584bc5e";
const actor={profileId:"91",authUserId:"13488f6e-8ea0-49e3-9806-68d444e11832",authSessionId:"6622aa5a-236b-4197-8f01-48d950c4dc41",isGlobalSystemAdmin:false};
const command={op:"notifications.resolve",args:{eventId}};
const current={eventId,kind:"erp",id:"16",path:"/dms/documents/record/2",read:false};
describe("V3 authenticated notification details",()=>{
  beforeEach(()=>{
    vi.clearAllMocks();
    m.admit.mockResolvedValue({permitId:eventId});
    m.resolve.mockResolvedValue(current);
    m.notice.mockResolvedValue({title:"Document DMS-002",summary:"New inspection request",read:false});
  });
  it("fetches details for a single current event through the authorized ERP profile",async()=>{
    expect(await dispatchNotifications(command,actor,true)).toMatchObject({
      ...current,title:"Document DMS-002",summary:"New inspection request",
    });
    expect(m.notice).toHaveBeenCalledWith(91,16,false);
    expect(m.admit).toHaveBeenCalledOnce();
  });
  it("denies stale event references and unsolicited notification IDs",async()=>{
    m.notice.mockResolvedValueOnce(null);
    await expect(dispatchNotifications(command,actor,true)).rejects.toThrow("unavailable");
    await expect(dispatchNotifications({...command,args:{eventId,notificationId:72}},actor,true)).rejects.toThrow("invalid_request");
    expect(m.notice).toHaveBeenCalledTimes(1);
  });
  it("never treats an HR source id as a bell id",async()=>{
    const leave={eventId,kind:"leaveChange",id:"806",read:false};
    m.resolve.mockResolvedValueOnce(leave);
    expect(await dispatchNotifications(command,actor,true)).toEqual(leave);
    expect(m.notice).not.toHaveBeenCalled();
    m.resolve.mockResolvedValueOnce({...leave,erpNotificationId:"551"});
    const path="/admin/hr/employees/record/37?task=leave&task_id=806";
    m.notice.mockResolvedValueOnce({title:"Leave approved",read:false,path});
    expect(await dispatchNotifications(command,actor,true)).toMatchObject({...leave,path});
    expect(m.notice).toHaveBeenCalledWith(91,551,true);
  });
  it("keeps a denied HR target as a summary and preserves already authorized evidence",async()=>{
    const linked={eventId,kind:"leaveChange",id:"806",erpNotificationId:"551",read:false};
    m.resolve.mockResolvedValueOnce(linked);
    m.notice.mockResolvedValueOnce({title:"Leave approved",read:false,path:null});
    const summary=await dispatchNotifications(command,actor,true);
    expect(summary).toMatchObject({...linked,title:"Leave approved"});
    expect(summary).not.toHaveProperty("path");
    const evidence={...linked,kind:"employeeExpiry",documentId:"23"};
    m.resolve.mockResolvedValueOnce(evidence);
    expect(await dispatchNotifications(command,actor,true)).toMatchObject(evidence);
    expect(m.notice).toHaveBeenLastCalledWith(91,551,false);
  });
  it("leaves web and chat resolution untouched and preserves upstream read state",async()=>{
    expect(await dispatchNotifications(command,actor,false)).toEqual(current);
    const chat={eventId,kind:"chat",id:eventId};
    m.resolve.mockResolvedValueOnce(chat);
    expect(await dispatchNotifications(command,actor,true)).toEqual(chat);
    expect(m.notice).not.toHaveBeenCalled();
    m.resolve.mockResolvedValueOnce({...current,read:true});
    expect(await dispatchNotifications(command,actor,true)).toMatchObject({read:true});
  });
});
