import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { documentRequests } from "../v3-document-requests";
import { feed } from "../v3-feed";

const rpc = vi.hoisted(()=>vi.fn());
vi.mock("../dms-v5/access",()=>({rpc,unavailable:()=>{ throw Error("Unavailable"); }}));
const f = vi.hoisted(()=>({caps:vi.fn(),tasks:vi.fn()}));
vi.mock("../v3-access",()=>({access:async()=>({accessRevision:"scope",shortcuts:[],queues:{},accessWarnings:[]}),
  assertFeedAccess:vi.fn()}));
vi.mock("../v3-approvals",()=>({approvals:async()=>({items:[]})}));
vi.mock("../v3-activity",()=>({activity:vi.fn()}));
vi.mock("../hr",()=>({dispatchHr:vi.fn()}));
vi.mock("../dms",()=>({mobileCapabilities:f.caps,readMobileTasks:f.tasks}));

const request = {
  id:15, kind:"missing", parent:{entityType:"employee",entityId:29}, ruleId:90,
  documentTypeId:41, sourceDocumentId:null, sourceVersionId:null, status:"requested",
  canonicalStatus:null, revision:5, requesterLabel:"Requester", assigneeId:19,
  assigneeLabel:"Officer", dueDate:"2026-12-01", notes:"Private details",
  submittedDocumentId:null, submittedVersionId:null,
  createdAt:"2026-12-01T10:00:00Z", updatedAt:"2026-12-01T10:00:00Z",
  actions:["start","reject"]
};
const renewal = {...request,kind:"renewal",ruleId:null,sourceDocumentId:44,sourceVersionId:3,actions:[]};
function reply(rows:unknown[],totalCount=rows.length) {
  rpc.mockImplementationOnce((_name,_args,schema)=>schema.parse({rows,totalCount}));
}

describe("Document requests",()=>{
  beforeEach(()=>vi.resetAllMocks());
  it("passes only the caller's audience and page to the authorized DMS reader",async()=>{
    reply([request, {...request,kind:"renewal"}, {...request,id:4,status:"cancelled",actions:[]},
      {...request,id:3,status:"submitted",actions:[]}]);
    const result=await documentRequests("assigned",1,"2026-12-02");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("mobile_dms_requests",{
      p_action:"list",p_data:{audience:"assigned",page:1}
    },expect.anything());
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id:"dms/missing/15", group:"work", overdue:true, priority:"high", actions:[],
      target:{kind:"documentRequest",audience:"assigned",requestKind:"missing",id:15,revision:5,page:1}
    });
    expect(JSON.stringify(result)).not.toContain("Private details");
  });

  it("keeps completed personal requests without a false overdue alert",async()=>{
    reply([{...request,status:"fulfilled",actions:[]}],26);
    const result=await documentRequests("mine",2,"2026-12-10");
    expect(result.items[0]).toMatchObject({
      group:"request",overdue:false,status:"fulfilled",target:{audience:"mine",page:2}
    });
    expect(result.more).toBe(false);
  });

  it("keeps a requester's renewals without management rights and distinguishes overlapping IDs",async()=>{
    f.caps.mockReturnValue({view:true,renewals:false,renewalsManage:false});
    f.tasks.mockResolvedValue({rows:[],more:false});
    reply([]);
    reply([request,renewal]);
    const result=await feed({} as AuthContext,false);
    expect(result.warnings).toEqual([]);
    expect(f.tasks).not.toHaveBeenCalledWith(expect.objectContaining({kind:"renewals"}),expect.anything());
    expect(result.items).toHaveLength(2);
    expect(result.items).toContainEqual(expect.objectContaining({
      id:"dms/renewal/15",group:"request",title:"Document renewal",reference:"Renewal #15",actions:[],
      target:{kind:"renewalRequest",audience:"mine",requestKind:"renewal",id:15,revision:5,page:1}
    }));
    expect(result.items.filter(item=>item.target.kind==="documentRequest").map(item=>item.id))
      .toEqual(["dms/missing/15"]);
    expect(JSON.stringify(result)).not.toContain("Private details");
  });

  it("uses the canonical work item once and keeps personal history separately addressable",async()=>{
    f.caps.mockReturnValue({view:true,renewals:true});
    f.tasks.mockImplementation(({kind})=>({rows:kind==="uploads"?[]:[
      {id:15,title:"Permit",status:"requested",documentId:44,canAct:true}
    ],more:false}));
    reply([{...renewal,actions:["start"]}]);
    reply([renewal]);
    const result=await feed({} as AuthContext,false);
    expect(result.warnings).toEqual([]);
    expect(result.items.filter(item=>item.group==="work")).toMatchObject([
      {id:"dms/renewals/15",target:{kind:"dmsTask",taskKind:"renewals",documentId:44}}
    ]);
    expect(result.items.filter(item=>item.group==="request")).toMatchObject([
      {id:"dms/renewal/15",target:{kind:"renewalRequest",requestKind:"renewal",audience:"mine"}}
    ]);
  });

  it("preserves pagination for active and completed personal renewals",async()=>{
    reply(Array.from({length:25},(_,i)=>({...renewal,id:i+1})),26);
    const first = await documentRequests("mine",1,"2026-12-10");
    expect(first.more).toBe(true);
    expect(first.items).toHaveLength(25);
    reply([{...renewal,id:26,status:"fulfilled"}],26);
    const last = await documentRequests("mine",2,"2026-12-10");
    expect(last.more).toBe(false);
    expect(last.items[0]).toMatchObject({overdue:false,status:"fulfilled",
      target:{kind:"renewalRequest",audience:"mine",requestKind:"renewal",id:26,page:2}});
  });

  it("rejects bad revisions, incomplete pages and unknown server actions",async()=>{
    reply([{...request,revision:"5"}]);
    reply([request],20);
    reply([{...request,actions:["send"]}]);
    for(let i=0;i<3;i++) await expect(documentRequests("assigned",1,"2026-12-02")).rejects.toThrow();
  });
});
