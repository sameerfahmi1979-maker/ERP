import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { feed } from "../v3-feed";
const f = vi.hoisted(()=>({access:vi.fn(),caps:vi.fn(),hr:vi.fn(),tasks:vi.fn(),activity:vi.fn(),approvals:vi.fn()}));
const documents = vi.hoisted(()=>vi.fn());
vi.mock("../v3-document-requests",()=>({documentRequests:documents}));
vi.mock("../v3-access",()=>({access:f.access,assertFeedAccess:vi.fn()}));
vi.mock("../v3-approvals",()=>({approvals:f.approvals}));
vi.mock("../v3-activity",()=>({activity:f.activity}));
vi.mock("../hr",()=>({dispatchHr:f.hr}));
vi.mock("../dms",()=>({mobileCapabilities:f.caps,readMobileTasks:f.tasks}));
const ctx = {} as AuthContext;
const identity = {accessRevision:"a",shortcuts:["upload"],queues:{},accessWarnings:[],employeeId:null};
const change = {id:"future/22",area:"Inspection",group:"approval",title:"Crane #22",target:{kind:"workflow",href:"/modules/inspections/record/22"},priority:"high"};
beforeEach(()=>{
  vi.resetAllMocks();
  f.access.mockResolvedValue(identity);
  f.activity.mockResolvedValue({recent:[],warnings:[],unread:0});
  f.approvals.mockResolvedValue({items:[],warnings:[]});
  f.caps.mockReturnValue({});
  documents.mockResolvedValue({items:[],more:false});
});
describe("V3 day and inbox",()=>{
  it("checks assigned documents for Today, adds personal history only in Inbox and honors access loss",async()=>{
    await feed(ctx,true);
    expect(documents).not.toHaveBeenCalled();
    f.caps.mockReturnValue({view:true});
    f.tasks.mockResolvedValue({rows:[],more:false});
    await feed(ctx,true);
    expect(documents).toHaveBeenCalledExactlyOnceWith("assigned",1,expect.any(String));
    documents.mockRejectedValueOnce(Error("private error"));
    const inbox=await feed(ctx,false,2);
    expect(documents).toHaveBeenCalledWith("mine",2,expect.any(String));
    expect(inbox.warnings).toEqual(["Assigned document requests could not be checked. Refresh to try again."]);
  });
  it("renders a new server type once and exposes Inbox without inventing actions",async()=>{
    f.approvals.mockResolvedValue({items:[change,change],warnings:[]});
    const data=await feed(ctx,true);
    expect(data.items).toEqual([change]);
    expect(data.shortcuts).toEqual(["upload","inbox"]);
    expect(f.hr).not.toHaveBeenCalled();
  });
  it("reports a failed queue separately from no work",async()=>{
    f.approvals.mockRejectedValue(new Error("private"));
    f.activity.mockRejectedValue(new Error("private"));
    const data=await feed(ctx,true);
    expect(data.warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(data)).not.toContain("private");
    expect(data.unread).toBeNull();
  });
  it("uses current records for renewal and avoids duplicating an expiring document",async()=>{
    f.caps.mockReturnValue({renewals:true,view:true});
    f.tasks.mockImplementation(({kind})=>({rows:kind==="uploads"?[]:[{id:51,title:"Document",status:"requested",documentId:9,canAct:true}],more:false}));
    const data=await feed(ctx,false);
    expect(data.items).toHaveLength(1);
    expect(data.items[0].target).toMatchObject({kind:"dmsTask",taskKind:"renewals",documentId:9,id:51,page:1});
    f.tasks.mockImplementation(({kind})=>({rows:kind==="renewals"?[{id:51,title:"Document",status:"in_progress",documentId:9,canAct:true}]:[],more:false}));
    expect((await feed(ctx,false)).items[0].revision).not.toEqual(data.items[0].revision);
  });
  it("scopes leave and submission history to the verified employee",async()=>{
    f.access.mockResolvedValue({...identity,employeeId:7,queues:{leave:true,mine:true}});
    f.hr.mockImplementation(({op})=>({rows:[{id:31,revision:"4",employeeId:7,status:"pending",label:"Leave",startDate:"2026-12-18",endDate:"2026-12-19"}],more:op==="requests",nextAfterId:op==="requests"?31:null}));
    const data=await feed(ctx,false);
    expect(data.items.map(r=>r.group)).toEqual(["request","request"]);
    expect(data.after.mine).toEqual(31);
    expect(data.more).toBe(true);
    expect(f.hr).toHaveBeenCalledWith(expect.objectContaining({op:"leaveRequests",employeeId:7}),ctx);
    const home=await feed(ctx,true);
    expect(home.items).toHaveLength(0);
  });
  it("does not report completed AI processing as a saved document",async()=>{
    f.caps.mockReturnValue({upload:true});
    f.tasks.mockResolvedValue({rows:[{id:12,sessionCode:"X",title:"Card",status:"processed",documentId:null}],more:false});
    const result=await feed(ctx,true);
    expect(result.recent[0].status).not.toBe("Saved");
  });
  it("keeps earlier work reachable if the first page has only completed uploads",async()=>{
    f.caps.mockReturnValue({upload:true});
    f.tasks.mockResolvedValue({rows:[{id:12,title:"Card",status:"processed",documentId:3,filed:true}],more:true});
    const result=await feed(ctx,true);
    expect(result.items).toEqual([]);
    expect(result.moreWork).toBe(true);
    expect(result.recent[0].status).toBe("Saved");
    expect(result.shortcuts).toContain("inbox");
  });
  it("fails closed on lost session even if other queues are available",async()=>{
    f.access.mockRejectedValue(new Error("revoked"));
    await expect(feed(ctx,false)).rejects.toThrow();
    expect(f.tasks).not.toHaveBeenCalled();
  });
  it("discards the whole response if access changes while a queue is being read",async()=>{
    const {assertFeedAccess}=await import("../v3-access");
    vi.mocked(assertFeedAccess).mockRejectedValueOnce(new Error("access changed"));
    f.approvals.mockResolvedValue({items:[change],warnings:[]});
    await expect(feed(ctx,false)).rejects.toThrow("access changed");
    expect(assertFeedAccess).toHaveBeenCalledWith("a");
  });
});
