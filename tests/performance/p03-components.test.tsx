// @vitest-environment jsdom
import "../remediation/f05/setup";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {act,cleanup,fireEvent,render,screen,waitFor,within} from "@testing-library/react";
import {FluentProvider,webLightTheme} from "@fluentui/react-components";
import {ReadCacheBoundary} from "@/components/layout/read-cache-boundary";
import {usePersistentUiState,WorkspaceUiMemoryProvider} from "@/hooks/use-persistent-ui-state";
import { worklistColumnStorageKey } from "@/lib/ui/worklist-column-ids";
import type {AuthContext} from "@/lib/rbac/check";
const state=vi.hoisted(()=>({refresh:vi.fn(),event:undefined as (()=>void)|undefined}));
vi.mock("@/hooks/use-workspace",()=>({useWorkspace:()=>({openTab:vi.fn()})}));
vi.mock("@/hooks/use-workspace-table-state",()=>({useWorkspaceTableState:()=>({search:"",setSearch:vi.fn(),filters:{},setFilters:vi.fn(),pagination:{pageIndex:0,pageSize:25},setPagination:vi.fn()})}));
vi.mock("@/hooks/realtime/use-realtime-sync",()=>({useRealtimeSync:({onEvent}:{onEvent:()=>void})=>{state.event=onEvent;}}));
vi.mock("next/navigation",()=>({useRouter:()=>({refresh:state.refresh})}));
vi.mock("@/features/hr/employees/document-create/hr-document-employee-create-wizard",()=>({HrDocumentEmployeeCreateWizard:()=>null}));
vi.mock("@/server/actions/hr/employees",()=>({archiveEmployee:vi.fn()}));
vi.mock("@/server/actions/dms/documents",()=>({archiveDmsDocument:vi.fn(),unarchiveDmsDocument:vi.fn(),deleteDmsDocument:vi.fn()}));
vi.mock("@/server/actions/dms/ai-search",()=>({aiSearchDmsDocuments:vi.fn()}));
vi.mock("@/server/actions/dms/semantic-search",()=>({semanticSearchDmsDocuments:vi.fn()}));
import {EmployeesTable} from "@/features/hr/employees/employees-table";
import {DmsDocumentsTable} from "@/features/dms/documents/dms-documents-table";
import type {DmsDocumentRow} from "@/server/actions/dms/documents";
const identity={authUserId:"integration-synthetic-p03",scopeVersion:"integration-p03-v1"};
const auth={profile:{id:1,auth_user_id:identity.authUserId,must_change_password:false},isAccountActive:true,roleCodes:[],roleAssignments:[],permissionCodes:[],globalPermissionCodes:[]} as unknown as AuthContext;
const fetcher=vi.fn();
function show(child:React.ReactNode){return render(<ReadCacheBoundary {...identity}><WorkspaceUiMemoryProvider>{child}</WorkspaceUiMemoryProvider></ReadCacheBoundary>);}
beforeEach(()=>{state.refresh.mockClear();fetcher.mockReset();fetcher.mockImplementation(async()=>Response.json({success:true,data:[]}));vi.stubGlobal("fetch",fetcher);});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();});
it("actual employee component reuses SSR and independently starts lean choices without initial employee refetch",async()=>{
 show(<EmployeesTable initialReadIdentity={identity} initialRows={[]} initialTotal={0} initialUpdatedAt={Date.now()} authContext={auth}/>);
 await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2));
 const urls=fetcher.mock.calls.map(c=>String(c[0]));expect(urls.every(url=>url.includes("employee-filter-"))).toBe(true);
 expect(screen.getByRole("region",{name:"Scrollable employees"}).getAttribute("aria-busy")).toBe("false");
 expect(screen.queryByRole("alert")).toBeNull();
});
it("employee choice denial remains an error with retry, not an empty successful filter",async()=>{
 fetcher.mockResolvedValue(Response.json({success:false,error:"Permission denied"},{status:403}));
 show(<EmployeesTable initialReadIdentity={identity} initialRows={[]} initialTotal={0} initialUpdatedAt={Date.now()} authContext={auth}/>);
 await screen.findByRole("button",{name:"Retry Company choices"});
 expect(screen.getByRole("button",{name:"Retry Nationality choices"})).toBeTruthy();
 expect(screen.getAllByRole("alert")).toHaveLength(2);
 expect(screen.getByRole("region",{name:"Scrollable employees"}).closest("[inert]")).toBeNull();
});
it("employee page denial never claims an empty successful result or invites first-record creation",async()=>{
 fetcher.mockResolvedValue(Response.json({success:false,error:"Permission denied"},{status:403}));
 show(<EmployeesTable initialReadIdentity={identity} initialRows={[]} initialTotal={0} initialUpdatedAt={0} authContext={auth}/>);
 await waitFor(()=>expect(screen.getByText("Employee records could not be loaded.")).toBeTruthy());
 expect(screen.getByText("Employee count unavailable")).toBeTruthy();
 expect(screen.queryByText("No employees found")).toBeNull();expect(screen.queryByText("No results")).toBeNull();
 expect(screen.queryByRole("button",{name:"Add first employee"})).toBeNull();
 expect(screen.getByRole("region",{name:"Scrollable employees"}).closest('[inert]')).toBeTruthy();
});
it("actual DMS component reuses SSR, refreshes just the read and never full-route refreshes",async()=>{
 fetcher.mockResolvedValue(Response.json({success:true,data:{rows:[],totalCount:0,page:1,pageSize:25}}));
 show(<DmsDocumentsTable initialSeed={{identity,params:{page:1,pageSize:25,sortKey:"created_at",sortDir:"desc",filters:{excludeArchived:true}},data:{rows:[],totalCount:0,page:1,pageSize:25},updatedAt:Date.now()}} initialDocuments={[]} initialTotal={0} initialUpdatedAt={Date.now()}/>);
 expect(fetcher).not.toHaveBeenCalled();fireEvent.click(screen.getByRole("button",{name:"Refresh documents"}));
 await waitFor(()=>expect(fetcher).toHaveBeenCalledOnce());expect(state.refresh).not.toHaveBeenCalled();
 await waitFor(()=>expect(screen.getByRole("region",{name:"Scrollable documents"}).getAttribute("aria-busy")).toBe("false"));
});
it("DMS criteria change fetches server results with current search and the bounded page",async()=>{
 fetcher.mockResolvedValue(Response.json({success:true,data:{rows:[],totalCount:0,page:1,pageSize:25}}));
 show(<DmsDocumentsTable initialSeed={{identity,params:{page:1,pageSize:25,sortKey:"created_at",sortDir:"desc",filters:{excludeArchived:true}},data:{rows:[],totalCount:0,page:1,pageSize:25},updatedAt:Date.now()}} initialDocuments={[]} initialTotal={0} initialUpdatedAt={Date.now()}/>);
 fireEvent.change(screen.getByRole("textbox",{name:"Search documents"}),{target:{value:"مستند"}});
 await waitFor(()=>expect(fetcher).toHaveBeenCalledOnce());
 const params=JSON.parse(fetcher.mock.calls[0][1].body);expect(params.pageSize).toBe(25);expect(params.filters.search).toBe("مستند");
});

it("All Documents loads taxonomy only when filters open and retries it without retiring the counted list", async () => {
 const record={id:1,document_no:"SYN-1",title:"Permitted document",status:"active"} as DmsDocumentRow;
 const data={rows:[record],totalCount:1,page:1,pageSize:25};
 fetcher.mockResolvedValueOnce(Response.json({success:false},{status:403}));
 fetcher.mockResolvedValueOnce(Response.json({success:true,data:{categories:[],documentTypes:[{id:4,name_en:"Policy"}]}}));
 show(<DmsDocumentsTable initialSeed={{identity,params:{page:1,pageSize:25,sortKey:"created_at",sortDir:"desc",filters:{excludeArchived:true}},data,updatedAt:Date.now()}}
  initialDocuments={[record]} initialTotal={1} initialUpdatedAt={Date.now()}/>);
 expect(screen.getByText("Permitted document")).toBeTruthy();
 expect(screen.getByText(/1 permitted document;/)).toBeTruthy();
 expect(fetcher).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole("button",{name:"Edit filters"}));
 await screen.findByText("Document types and categories could not be loaded.");
 expect(fetcher).toHaveBeenCalledTimes(1);
 expect(fetcher.mock.calls[0][0]).toBe("/api/reads/dms-list-choices");
 expect(fetcher.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
 expect(screen.getByText("Permitted document")).toBeTruthy();
 expect(screen.getByText(/1 permitted document;/)).toBeTruthy();
 fireEvent.click(screen.getByRole("button",{name:"Retry filter choices"}));
 await screen.findByRole("option",{name:"Policy"});
 expect(fetcher).toHaveBeenCalledTimes(2);
 fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
 expect(screen.getByText("Permitted document")).toBeTruthy();
});

it("retained type and category labels use the admitted counted rows without opening filters", () => {
 const record={id:2,document_no:"SYN-2",title:"Retained document",status:"active",document_type_id:4,category_id:8,
  document_type:{name_en:"Retired type"},category:{name_en:"Retired category"}} as DmsDocumentRow;
 const data={rows:[record],totalCount:1,page:1,pageSize:25};
 function RestoredTable() {
  usePersistentUiState("dms-documents:type",4);
  usePersistentUiState("dms-documents:category",8);
  return <DmsDocumentsTable initialSeed={{identity,params:{page:1,pageSize:25,sortKey:"created_at",sortDir:"desc",
   filters:{excludeArchived:true,document_type_id:4,category_id:8}},data,updatedAt:Date.now()}}
   initialDocuments={[record]} initialTotal={1} initialUpdatedAt={Date.now()}/>;
 }
 show(<RestoredTable/>);
 expect(screen.getByRole("button",{name:"Remove Type filter"}).textContent).toContain("Retired type");
 expect(screen.getByRole("button",{name:"Remove Category filter"}).textContent).toContain("Retired category");
 expect(fetcher).not.toHaveBeenCalled();
});

it("closing filters aborts the pending taxonomy read and discards a late response", async () => {
 const data={rows:[],totalCount:0,page:1,pageSize:25};
 const former=Promise.withResolvers<Response>(),current=Promise.withResolvers<Response>();
 fetcher.mockReturnValueOnce(former.promise).mockReturnValueOnce(current.promise);
 show(<FluentProvider theme={webLightTheme}><DmsDocumentsTable initialSeed={{identity,params:{page:1,pageSize:25,sortKey:"created_at",sortDir:"desc",filters:{excludeArchived:true}},data,updatedAt:Date.now()}}
  initialDocuments={[]} initialTotal={0} initialUpdatedAt={Date.now()}/></FluentProvider>);
 const clickFocused=async(element:HTMLElement)=>act(async()=>{element.focus();fireEvent.click(element);});
 await clickFocused(screen.getByRole("button",{name:"Edit filters"}));
 const dialog=await screen.findByRole("dialog",{name:"Edit filters"});
 await waitFor(()=>expect(fetcher).toHaveBeenCalledOnce());
 const signal=fetcher.mock.calls[0][1].signal as AbortSignal;
 await clickFocused(within(dialog).getByRole("button",{name:"Cancel"}));
 expect(signal.aborted).toBe(true);
 await waitFor(()=>expect(dialog.isConnected).toBe(false));

 await clickFocused(await screen.findByRole("button",{name:"Edit filters"}));
 await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2));
 expect(fetcher.mock.calls.map(([url])=>url)).toEqual(["/api/reads/dms-list-choices","/api/reads/dms-list-choices"]);
 const reopenedSignal=fetcher.mock.calls[1][1].signal as AbortSignal;
 expect(reopenedSignal).not.toBe(signal);
 expect(reopenedSignal.aborted).toBe(false);
 // JSDOM does not perform the default Tab focus movement. Model that step
 // on the newly mounted Fluent surface before asserting accessible roles.
 const reopened=await waitFor(()=>{
  const surface=document.querySelector<HTMLElement>('[role="dialog"]');
  if(!surface)throw new Error("Reopened filter dialog did not mount");
  return surface;
 });
 const firstControl=within(reopened).getByLabelText("Close Edit filters");
 await act(async()=>{fireEvent.keyDown(reopened,{key:"Tab",code:"Tab"});firstControl.focus();});
 expect(document.activeElement).toBe(firstControl);
 expect(await screen.findByRole("dialog",{name:"Edit filters"})).toBe(reopened);

 await act(async()=>{former.resolve(Response.json({success:true,data:{categories:[],documentTypes:[{id:2,name_en:"Late type"}]}}));});
 expect(screen.queryByRole("option",{name:"Late type"})).toBeNull();
 await act(async()=>{current.resolve(Response.json({success:true,data:{categories:[],documentTypes:[{id:3,name_en:"Current type"}]}}));});
 await within(reopened).findByRole("option",{name:"Current type"});
 expect(screen.queryByRole("option",{name:"Late type"})).toBeNull();
 expect(fetcher).toHaveBeenCalledTimes(2);
});

it("All Documents restores its 44px ZIP column only for permitted users", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.getAttribute("aria-label") === "Scrollable documents" ? 850 : 0;
  });
  const owner = "00000000-0000-4000-8000-000000000003";
  const preferenceKey = worklistColumnStorageKey(owner, "dms-documents")!;
  const view = (canDownload: boolean) => <ReadCacheBoundary {...identity}>
    <WorkspaceUiMemoryProvider principalId={owner}>
      <DmsDocumentsTable
        initialSeed={{
          identity,
          params: { page: 1, pageSize: 25, sortKey: "created_at", sortDir: "desc", filters: { excludeArchived: true } },
          data: { rows: [], totalCount: 0, page: 1, pageSize: 25 },
          updatedAt: Date.now(),
        }}
        initialDocuments={[]} initialTotal={0} initialUpdatedAt={Date.now()}
        canDownload={canDownload}
      />
    </WorkspaceUiMemoryProvider>
  </ReadCacheBoundary>;

  const ui = render(view(true));
  fireEvent.click(screen.getByRole("button", { name: "Edit columns" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "Title width" }), { target: { value: "380" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(localStorage.getItem(preferenceKey)).toContain('"width":380');
  expect(screen.getByRole("table", { name: "Documents" }).style.minWidth).toBe("850px");
  expect(screen.getByRole("columnheader", { name: "Actions" })).toBeTruthy();
  expect(ui.container.querySelector<HTMLTableColElement>("col:last-child")?.style.width).toBe("104px");
  Object.defineProperty(screen.getByRole("region", { name: "Scrollable documents" }), "scrollTo", { value: vi.fn() });
  fireEvent.click(screen.getByRole("button", { name: "Fit to screen" }));
  expect(screen.getByRole("columnheader", { name: "Title" }).style.width).toBe("380px");
  expect(screen.getByRole("button", { name: "Last columns" })).toBeTruthy();
  expect(localStorage.getItem(preferenceKey)).toContain('"width":380');
  fireEvent.click(screen.getByRole("button", { name: "Edit columns" }));
  fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(localStorage.getItem(preferenceKey)).toBeNull();
  expect(ui.container.querySelector("col")?.style.width).toBe("44px");
  expect(screen.getByRole("checkbox", { name: "Select this page for ZIP" })).toBeTruthy();

  ui.rerender(view(false));
  fireEvent.click(screen.getByRole("button", { name: "Edit columns" }));
  fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(ui.container.querySelector("col")?.style.width).not.toBe("44px");
  expect(screen.queryByRole("checkbox", { name: "Select this page for ZIP" })).toBeNull();
});
