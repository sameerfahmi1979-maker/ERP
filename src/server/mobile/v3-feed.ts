import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthContext } from "@/lib/rbac/check";
import { mobileCapabilities, readMobileTasks } from "./dms";
import { dispatchHr } from "./hr";
import { access, assertFeedAccess } from "./v3-access";
import { activity } from "./v3-activity";
import { approvals } from "./v3-approvals";
import { documentRequests } from "./v3-document-requests";
import type { Cursors, WorkItem } from "./v3-contract";

const id = z.int().positive();
const base = z.object({ id, revision:z.string().min(1) });
const task = z.object({ id, title:z.string(), status:z.string(), documentId:id.nullish(),
  expiry:z.string().nullish(), sessionCode:z.string().nullish(), canAct:z.boolean().optional(),filed:z.boolean().optional(),
  replacementDocumentId:id.nullish() });
const history = base.extend({ employeeId:id, label:z.string(), status:z.string() });
const leave = base.extend({ label:z.string(),status:z.string(),startDate:z.string(),endDate:z.string() });
const service = base.extend({ employeeId:id,title:z.string(),review:z.string(),fulfilment:z.string(),
  canRead:z.boolean(),canDecide:z.boolean(),canFulfil:z.boolean() });
const assignment = base.extend({title:z.string(),status:z.string(),startDate:z.string().nullable(),endDate:z.string().nullable()});
const list = <T extends z.ZodType>(row:T) => z.object({
  rows:z.array(row), more:z.boolean(), nextAfterId:id.nullish()
});
const activeRenewals = new Set(["requested","in_progress","waiting_for_document"]);
const attention = new Set(["review_pending","awaiting_review","requires_review","failed","rejected","needs_review",
  "ocr_failed","ai_failed","ai_complete","review_in_progress","uploaded","unconfirmed"]);
const today = () => new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Dubai"}).format(new Date());
const ordered = (a:WorkItem,b:WorkItem) => Number(b.priority==="high")-Number(a.priority==="high")
  || (a.due??"9999").localeCompare(b.due??"9999") || Number(b.group==="approval")-Number(a.group==="approval");

type Slice = {
  items: WorkItem[];
  recent?: WorkItem[];
  warnings?: string[];
  more?: boolean;
  unread?: number|null;
  next?: Cursors;
};

// A cursor is only a position. Every page resolves capabilities, employee
// identity and visibility again through the same readers as the native screens.
export async function feed(ctx:AuthContext,home:boolean,page=1,after:Cursors={}) {
  const {queues,accessWarnings,...info}=await access(ctx);
  const employeeId=info.employeeId;
  const caps=mobileCapabilities(ctx);
  const day=today();
  const jobs: {label:string; read:()=>Promise<Slice>}[]=[];
  const source=(label:string,read:()=>Promise<Slice>)=>jobs.push({label,read});
  source("Approvals",()=>approvals(ctx,page,home?5:40));
  if(home) source("Notifications",async()=>({items:[],...await activity(ctx)}));

  function documents(kind:"renewals"|"expiring"|"uploads") {
    source(kind==="uploads"?"Uploads":kind==="renewals"?"Renewals":"Expiring documents",async()=>{
      const data=list(task).parse(await readMobileTasks({kind,page},ctx));
      const items:WorkItem[]=[],recent:WorkItem[]=[];
      for(const r of data.rows) {
        if(kind==="renewals" && (!r.documentId || !activeRenewals.has(r.status))) continue;
        const overdue=!!r.expiry && r.expiry<day;
        const row:WorkItem={
          id:"dms/"+kind+"/"+r.id,revision:createHash("sha256").update(JSON.stringify([kind,r])).digest("hex"),title:r.title,
          reference:kind==="uploads"?"Upload #"+r.id:kind==="renewals"?"Renewal #"+r.id:"Document #"+r.id,
          summary:kind==="expiring"?"Document expiring":kind==="renewals"?"Document renewal":"Upload",
          status:r.filed && r.documentId ? "Saved" : r.status,area:"Documents",group:"work",actions:[],overdue,
          priority:overdue?"high":"normal",due:r.expiry??null,
          target:{kind:"dmsTask",taskKind:kind,id:r.id,page,sessionCode:r.sessionCode,documentId:r.documentId}
        };
        if(kind!=="uploads") items.push(row);
        else if(attention.has(r.status)) items.push(row);
        else if(home) recent.push(row);
      }
      return {items,recent,more:data.more};
    });
  }
  if(caps.renewals) documents("renewals");
  if(caps.view) documents("expiring");
  if(caps.view) {
    source("Assigned document requests",()=>documentRequests("assigned",page,day));
    if(!home) source("My document requests",()=>documentRequests("mine",page,day));
  }
  if(caps.upload||caps.review||caps.view) documents("uploads");

  if(employeeId && queues.leave && !home) source("Leave",async()=>{
    const data=list(leave).parse(await dispatchHr({op:"leaveRequests",employeeId,page},ctx));
    return {more:data.more,items:data.rows.map(r=>({
      id:"my-leave/"+r.id,area:"Leave",title:r.label,reference:"Leave #"+r.id,
      summary:r.startDate+" – "+r.endDate,status:r.status,due:null,priority:"normal",
      revision:r.revision,group:"request",actions:[],
      target:{kind:"myLeave",id:r.id,employeeId,revision:r.revision,page}
    }))};
  });

  if(employeeId && queues.work) for(const kind of ["assignments","blocks"] as const) {
    source(kind==="assignments"?"Assignments":"Work restrictions",async()=>{
      const data=list(assignment).parse(await dispatchHr({op:"operationRecords",employeeId,page,kind},ctx));
      return {more:data.more,items:data.rows.filter(r=>(!r.endDate || r.endDate>=day) &&
        !["closed","cancelled","resolved","completed","inactive"].includes(r.status)).map(r=>({
        id:kind+"/"+r.id,area:"HR",reference:(kind==="assignments"?"Assignment #":"Work restriction #")+r.id,
        title:r.title,summary:r.startDate?"From "+r.startDate:"",status:r.status,due:r.endDate,
        priority:kind==="blocks"?"high":"normal",revision:r.revision,group:"work",actions:[],
        target:{kind:"hrOperation",recordKind:kind,id:r.id,revision:r.revision,employeeId}
      }))};
    });
  }

  for(const key of ["mine","proposals","services","serviceReview"] as const) {
    const own=key==="mine"||key==="services";
    if(!queues[key] || (own&&(!employeeId||home)) || (page>1&&!after[key])) continue;
    source(own?"My requests":"HR reviews",async()=>{
      const cursor=after[key]??0;
      const items:WorkItem[]=[];
      const progress=(data:{more:boolean;nextAfterId?:number|null})=>{
        if(data.more && (!data.nextAfterId || data.nextAfterId===cursor)) throw Error("Unavailable page");
        return {items,more:data.more,next:data.more?{[key]:data.nextAfterId}:{}};
      };
      if(key==="mine" || key==="proposals") {
        const data=list(history).parse(await dispatchHr(own?{op:"requests",scope:"own",after:cursor}:
          {op:"inbox",kind:"proposal",after:cursor},ctx));
        for(const r of data.rows) {
          if(own && r.employeeId!==employeeId) throw Error("Request changed");
          items.push({id:"proposal/"+r.id,area:"HR",title:r.label,reference:"HR request #"+r.id,
            summary:own?"My request":"Review request",status:r.status,due:null,priority:"normal",
            revision:r.revision,group:own?"request":"approval",actions:[],
            target:{kind:"hrRequest",requestKind:"proposal",review:!own,id:r.id,employeeId:r.employeeId,revision:r.revision}});
        }
        return progress(data);
      }
      const data=list(service).parse(await dispatchHr({op:"serviceRequests",employeeId:own?employeeId:null,
        scope:own?"own":"review",status:"all",after:cursor},ctx));
      for(const r of data.rows) {
        if(own && r.employeeId!==employeeId) throw Error("Service changed");
        if(!own && (r.employeeId===employeeId || (!r.canDecide && !r.canFulfil))) continue;
        items.push({id:"service/"+r.id,area:"HR",title:r.canRead?r.title:"Employee service",
          reference:"Service #"+r.id,summary:own?"My request":r.canDecide?"Review request":"Ready for HR action",
          status:r.fulfilment==="fulfilled"?"fulfilled":r.review,due:null,priority:"normal",revision:r.revision,
          group:own?"request":r.canDecide?"approval":"work",actions:[],
          target:{kind:"hrService",review:!own,employeeId:r.employeeId,id:r.id,revision:r.revision}});
      }
      return progress(data);
    });
  }

  // Preserve successful sources on a partial outage. Cap concurrent readers to
  // avoid multiplying database pressure when a supervisor opens a large queue.
  const slices:Slice[]=[];
  for(let index=0;index<jobs.length;index+=4) {
    slices.push(...await Promise.all(jobs.slice(index,index+4).map(async job=>{
      try{return await job.read();}
      catch{return {items:[],warnings:[job.label+" could not be checked. Refresh to try again."]};}
    })));
  }
  await assertFeedAccess(info.accessRevision);
  const warnings=[...new Set([...accessWarnings,...slices.flatMap(s=>s.warnings??[])])];
  const distinct=new Map<string,WorkItem>();
  const renewals=new Set<number>();
  for(const row of slices.flatMap(s=>s.items)) {
    if(row.target.taskKind==="renewals") renewals.add(Number(row.target.documentId));
    if(row.target.taskKind==="expiring" && renewals.has(Number(row.target.documentId))) continue;
    if(!distinct.has(row.id)) distinct.set(row.id,row);
  }
  const items=[...distinct.values()].sort(ordered);
  const shortcuts=[...info.shortcuts];
  if((items.length || slices.some(s=>s.more)) && !shortcuts.includes("inbox")) shortcuts.splice(shortcuts.includes("radio")?shortcuts.indexOf("radio"):shortcuts.length,0,"inbox");
  const next:Cursors={};
  for(const s of slices) Object.assign(next,s.next);
  return {...info,shortcuts,version:3,page,after:next,warnings,
    moreWork:home && (items.length>5 || slices.some(s=>s.more)),
    more:!home && page<100000 && slices.some(s=>s.more),
    items:home?items.slice(0,5):items,
    recent:home?slices.flatMap(s=>(s.recent??[]).slice(0,3)).slice(0,6):[],
    unread:slices.find(s=>s.unread!==undefined)?.unread??null};
}
