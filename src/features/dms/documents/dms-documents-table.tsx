"use client";

import { WorklistColgroup, WorklistFitControl, WorklistScrollRegion } from "@/components/erp/table/worklist-fit-control";
import {DmsDocumentComparison} from "./dms-document-comparison";
import {Checkbox} from '@/components/ui/checkbox';
import {useDmsSelectedDownload} from '@/hooks/use-dms-selected-download';
import {getSelectedDmsDownloadFiles} from '@/server/actions/dms/selected-download';

import { useEffect, useId, useLayoutEffect, useMemo, useState, useTransition,useRef } from "react";
import { useQuery } from "@tanstack/react-query";

import { toast } from "sonner";
import { format, parseISO } from "date-fns";
import {
  Plus,
  Search,
  ExternalLink,
  Archive,
  ArchiveX,
  FileText,
  RefreshCw,
  Sparkles,
  Compass,
  Loader2,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ERPComboboxOption } from "@/components/erp/combobox";
import { Badge } from "@/components/ui/badge";
import { useWorkspace } from "@/hooks/use-workspace";
import { DmsDocumentStatusBadge } from "./dms-document-status-badge";
import {dmsBusinessDate, msUntilDmsBusinessMidnight} from "@/lib/dms/expiry-calendar";
import { DmsExpiryBadge } from "./dms-expiry-badge";
import { DmsLoadingStatus } from "@/features/dms/dms-loading-status";
import { archiveDmsDocument, unarchiveDmsDocument } from "@/server/actions/dms/documents";
import type { DmsDocumentRow } from "@/server/actions/dms/documents";
import { DmsRiskBadge } from "./dms-risk-badge";
import { askDmsDocumentsQuestion,searchDmsDocumentsByIntent } from "@/server/actions/dms/ai-search";
import {useReadCacheOwner,type ReadCacheOwner} from "@/components/layout/read-cache-boundary";
import { semanticSearchDmsDocuments } from "@/server/actions/dms/semantic-search";
import {filterSearchCandidateIds} from "@/server/actions/ai/search-candidates";
import type { DmsAiSearchResult, DmsSearchIntent, DmsSemanticSearchResult } from "@/lib/dms/ai/types";
import { SortColHeader } from "@/components/erp/table/sort-col-header";
import { TablePagination } from "@/components/erp/table/table-pagination";
import { useServerPage } from "@/hooks/use-server-page";
import type { ServerPageSeed } from "@/hooks/use-server-page";
import { QueryReadBoundary } from "@/components/erp/query-read-boundary";
import { ConfiguredRow, EditColumns, EditFilters, useListColumns, type ListColumn } from "@/components/erp/table/list-controls";
import { useRealtimeSync } from "@/hooks/realtime/use-realtime-sync";
import { usePersistentUiState } from "@/hooks/use-persistent-ui-state";
import {documentLifecycle} from "@/lib/dms/lifecycle";
import { readJson, retryAuthorizedRead } from "@/lib/reads/client";
import { dmsListChoicesSchema, type DmsListChoice } from "@/lib/reads/dms-list-choices-schema";

type DocColKey =
  | "docNo"
  | "title"
  | "type"
  | "status"
  | "expiry"
  | "tags";

const DEFAULT_DOC_COL_WIDTHS: Record<DocColKey, number> = {
  docNo: 110,
  title: 320,
  type: 150,
  status: 100,
  expiry: 130,
  tags: 100,
};

const DOC_COLUMNS: ListColumn[] = [
  { id: "selection", width: 44, label: "Download selection", visible: true, required: true, resizable: false, position: "start" },
  ...Object.entries(DEFAULT_DOC_COL_WIDTHS).map(([id,width])=>({id,width,label:({docNo:"Document number",title:"Title",type:"Type",status:"Status",expiry:"Expiry",tags:"Tags"} as Record<string,string>)[id],visible:true,required:id==="docNo" || id==="title"})),
];
const DOC_COLUMNS_WITHOUT_DOWNLOAD=DOC_COLUMNS.filter(c=>c.id!=='selection');

type SearchMode = "auto" | "quick" | "safe" | "content" | "ai" | "semantic";

const DMS_STATUS_FILTER_VALUES = [
  "draft",
  "pending_review",
  "approved",
  "active",
  "expired",
  "archived",
  "rejected",
  "superseded",
];

function dmsStatusFilterLabel(s: string): string {
  return s === "superseded" ? "Renewed" : s.replace("_", " ").replace(/\b\w/g, (l) => l.toUpperCase());
}

const DMS_CONFIDENTIALITY_FILTER_VALUES = ["internal", "company", "hr", "finance", "legal", "executive"];

const DMS_EXPIRY_FILTER_OPTIONS: ERPComboboxOption[] = [
  { value: "expired", label: "Expired" },
  { value: "expiring_30", label: "Expiring ≤ 30d" },
  { value: "valid", label: "Valid" },
  { value: "no_expiry", label: "No Expiry" },
];

function taxonomyOptions(choices: DmsListChoice[], selectedId: number | null, label?: string) {
  const options = choices.map(choice => ({ value: String(choice.id), label: choice.name_en }));
  if (selectedId !== null && !choices.some(choice => choice.id === selectedId)) {
    options.push({ value: String(selectedId), label: label ?? `#${selectedId}` });
  }
  return options;
}

interface DmsDocumentsTableProps {
  initialSeed?: ServerPageSeed<DmsDocumentRow>;
  initialDocuments: DmsDocumentRow[];
  initialTotal: number;
  initialUpdatedAt: number;
  /** Display capabilities only; server actions and row policies remain authoritative. */
  canCreate?: boolean;
  canEdit?: boolean;
  canArchive?: boolean;
  canDownload?: boolean;
  /** Only system_admin users — hard delete is permanently irreversible */
  canHardDelete?: boolean;
}

export function DmsDocumentsTable(props:DmsDocumentsTableProps){
  const owner=useReadCacheOwner();
  return <DmsDocumentsTableSession key={JSON.stringify([owner?.identity,owner?.generation,owner?.isLive()])} {...props}/>;
}
function DmsDocumentsTableSession({
  initialSeed,
  initialDocuments,
  initialTotal,
  initialUpdatedAt,
  canCreate = false,
  canEdit = false,
  canArchive = false,
  canDownload = false,
}: DmsDocumentsTableProps) {
  const zip=useDmsSelectedDownload();
  const [downloadSelection,setDownloadSelection]=useState<{key:string;ids:number[]}>({key:'',ids:[]});

  const { openTab } = useWorkspace();
  const [isPending, startTransition] = useTransition();
  const [lifecycleMode,setLifecycleMode]=usePersistentUiState("dms-documents:lifecycle",false);

  // ERP REALTIME.1B — live DMS document list sync.
  // Revalidate only the active protected read when another user changes a document.
  useRealtimeSync({
    table: "dms_documents",
    event: "*",
    debounceMs: 500,
    onEvent: () => {
      startTransition(() => {
        void uiReadDocuments.refetch();

      });
    },
  });

  const [search, setSearch] = usePersistentUiState("dms-documents:search", "");
  const [filterType, setFilterType] = usePersistentUiState<number | null>("dms-documents:type", null);
  const [filterCategory, setFilterCategory] = usePersistentUiState<number | null>("dms-documents:category", null);
  const [filterStatus, setFilterStatus] = usePersistentUiState<string | null>("dms-documents:status", null);
  const [filterConfidentiality, setFilterConfidentiality] = usePersistentUiState<string | null>("dms-documents:confidentiality", null);
  const [filterExpiry, setFilterExpiry] = usePersistentUiState<string | null>("dms-documents:expiry", null);

  // AI Search state
  const [comparisonIds,setComparisonIds]=useState<number[]>([]),[comparisonOpen,setComparisonOpen]=useState(false);
  const [searchMode, setSearchMode] = useState<SearchMode>("auto");
  const [aiQuestion, setAiQuestion] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [retainedAiResults, setAiResults] = useState<DmsAiSearchResult[] | null>(null);
  const owner=useReadCacheOwner(),searchEpoch=useRef(0);
  const [resultOwner,setResultOwner]=useState<ReadCacheOwner|null>(null);
  const aiResults=resultOwner===owner&&owner?.isLive()?retainedAiResults:null;
  const [aiPage,setAiPage]=useState(1),[aiTotal,setAiTotal]=useState(0);
  // Owner changes remount the keyed session above. Fence pending callbacks on unmount.
  useEffect(()=>()=>{searchEpoch.current++;},[]);
  const [aiIntent, setAiIntent] = useState<DmsSearchIntent | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [showIntent, setShowIntent] = useState(false);

  // Semantic Search state (DMS 12.5)
  const [semanticQuery, setSemanticQuery] = useState("");
  const [semanticLoading, setSemanticLoading] = useState(false);
  const [retainedSemanticResults, setSemanticResults] = useState<DmsSemanticSearchResult[] | null>(null);
  const semanticResults=resultOwner===owner&&owner?.isLive()?retainedSemanticResults:null;
  const [semanticError, setSemanticError] = useState<string | null>(null);

  const currentSearchScope=()=>({lifecycle:lifecycleMode?"all":"current",documentTypeIds:filterType?[filterType]:undefined,categoryId:filterCategory??undefined,status:filterStatus??undefined,confidentiality:filterConfidentiality??undefined,expiryState:filterExpiry==="expired"?"expired":filterExpiry==="expiring_30"?"expiring_soon":filterExpiry==="valid"?"valid":filterExpiry==="no_expiry"?"missing_expiry":undefined} as const);

  async function handleSemanticSearch() {
    if (!semanticQuery.trim()) return;
    setSemanticLoading(true);
    setSemanticResults(null);
    setSemanticError(null);
    const request=++searchEpoch.current,requestOwner=owner;
    const current=()=>searchEpoch.current===request&&requestOwner?.isLive();
    try {
      const result = await semanticSearchDmsDocuments(semanticQuery.trim());
      if(!current())return;
      if (result.success && result.data) {
        const allowed=await filterSearchCandidateIds({query:semanticQuery.trim(),mode:"semantic",candidateIds:result.data.map(r=>r.documentId),filters:currentSearchScope()});
        if(!current())return;
        if(!allowed.success||!allowed.data)throw Error("Semantic result access could not be verified");
        setSemanticResults(result.data.filter(row=>allowed.data!.includes(row.documentId)));
        setResultOwner(requestOwner);
      } else {
        setSemanticError(result.error ?? "Semantic search failed.");
      }
    } catch {
      if(!current())return;
      setSemanticError("Semantic search failed. Please try again.");
    } finally {
      if(current())setSemanticLoading(false);
    }
  }

  async function handleAiSearch(page=1,reuseIntent=false) {
    if (!aiQuestion.trim()) return;
    setAiLoading(true);
    setAiResults(null);
    setAiError(null);
    setAiIntent(null);
    setShowIntent(false);
    const request=++searchEpoch.current,requestOwner=owner;
    const current=()=>searchEpoch.current===request&&requestOwner?.isLive();
    try {
      const searchScope=currentSearchScope();
      const result=reuseIntent&&aiIntent?await searchDmsDocumentsByIntent(aiIntent,{page,pageSize:25},searchScope).then(r=>({success:r.success,error:r.error,data:r.data?{intent:aiIntent,results:r.data,totalCount:r.totalCount??0}:undefined})):await askDmsDocumentsQuestion(aiQuestion.trim(),searchScope);
      if(!current())return;
      if (result.success && result.data) {
        setAiResults(result.data.results);
        setAiIntent(result.data.intent);
        setAiTotal(result.data.totalCount);setAiPage(page);setResultOwner(requestOwner);
      } else {
        setAiError(result.error ?? "AI search failed.");
      }
    } catch {
      if(!current())return;
      setAiError("AI search failed. Please try again.");
    } finally {
      if(current())setAiLoading(false);
    }
  }

  const [page,setPageRaw]=usePersistentUiState("dms-documents:table:page",1);
  const [pageSize,setPageSizeRaw]=usePersistentUiState("dms-documents:table:size",25);
  const [sortKey,setSortKey]=usePersistentUiState<string|null>("dms-documents:table:sort","created_at");
  const [sortDir,setSortDir]=usePersistentUiState<"asc"|"desc">("dms-documents:table:direction","desc");
  const seed=useMemo(()=>({rows:initialDocuments,totalCount:initialTotal,page:1,pageSize:25}),[initialDocuments,initialTotal]);
  const [today,setToday]=useState(()=>dmsBusinessDate());
  useEffect(()=>{let timer:ReturnType<typeof setTimeout>;const schedule=()=>{timer=setTimeout(()=>{setToday(dmsBusinessDate());schedule();},msUntilDmsBusinessMidnight()+50);};schedule();return()=>clearTimeout(timer);},[]);
  const filters={excludeArchived:!lifecycleMode,search:search.trim()||undefined,searchMode:searchMode==="quick"?"quick":searchMode==="safe"?"safe_fts":searchMode==="content"?"content":undefined,document_type_id:filterType??undefined,category_id:filterCategory??undefined,status:filterStatus??undefined,confidentiality:filterConfidentiality??undefined,expired:filterExpiry==="expired"?true:undefined,expiring_soon:filterExpiry==="expiring_30"?true:undefined,expiry_from:filterExpiry==="valid"?today:undefined,expiryState:filterExpiry==="no_expiry"?"missing_expiry":undefined};
  const uiReadDocuments=useServerPage<DmsDocumentRow>({resource:"dms-documents",params:{page,pageSize,sortKey:sortKey??"created_at",sortDir,filters},...(initialSeed ? {seed:initialSeed} : {seedParams:{page:1,pageSize:25,sortKey:"created_at",sortDir:"desc",filters:{excludeArchived:true}},seed,updatedAt:initialUpdatedAt})});
  const total=uiReadDocuments.data?.totalCount??0;
  const totalPages=Math.max(1,Math.ceil(total/pageSize));
  useEffect(()=>{if(!uiReadDocuments.isBusy&&!uiReadDocuments.isError&&uiReadDocuments.data&&page>totalPages)setPageRaw(totalPages);},[uiReadDocuments.isBusy,uiReadDocuments.isError,uiReadDocuments.data,page,totalPages,setPageRaw]);
  const table={rows:uiReadDocuments.data?.rows??[],total,totalPages,page,pageSize,sortKey,sortDir,setPage:(value:number)=>setPageRaw(Math.max(1,Math.min(value,totalPages))),setPageSize:(value:number)=>{setPageSizeRaw(value);setPageRaw(1);},toggleSort:(field:string)=>{if(sortKey===field)setSortDir(dir=>dir==="asc"?"desc":"asc");else{setSortKey(field);setSortDir("asc");}setPageRaw(1);}};

  const selectionKey=JSON.stringify([page,pageSize,sortKey,sortDir,filters,searchMode]);
  const selectedDownloadIds=downloadSelection.key===selectionKey?table.rows.filter(doc=>downloadSelection.ids.includes(doc.id)).map(doc=>doc.id):[];
  const columnState = useListColumns("dms-documents", canDownload?DOC_COLUMNS:DOC_COLUMNS_WITHOUT_DOWNLOAD, "dms-documents", { trailingWidth: 104 });
  const { viewport } = columnState;
  const colWidths = Object.fromEntries(viewport.columns.map(column=>[column.id,column.width])) as Record<DocColKey,number>;

  function openDocument(id: number) {
    const mode = canEdit ? "edit" : "view";
    const route = `/dms/documents/record/${id}?mode=${mode}`;
    openTab({ route, title: `Document #${id}` });
  }

  function openNewDocument() {
    if (!canCreate) return;
    openTab({ route: "/dms/documents/record/new", title: "New Document" });
  }

  function handleArchive(doc: DmsDocumentRow) {
    if (!canArchive) return;
    startTransition(async () => {
      const result = doc.is_archived
        ? await unarchiveDmsDocument(doc.id, doc.updated_at)
        : await archiveDmsDocument(doc.id, doc.updated_at);
      if (result.success) {
        toast.success(doc.is_archived ? "Document unarchived" : "Document archived");
        void uiReadDocuments.refetch();

      } else {
        toast.error(result.error ?? "Action failed");
      }
    });
  }


  // ── Filter combobox options ──────────────────────────────────────────────
  const [filtersOpen, setFiltersOpen] = useState(false);
  const choiceInstance = useId();
  const choicesKey = useMemo(() => ["read", "dms-list-choices", owner?.identity, owner?.generation, choiceInstance], [owner, choiceInstance]);
  const choicesAdmitted = !!owner?.identity && owner.isLive() && (!initialSeed || owner.admits(initialSeed.identity));
  const showMetadataFilters = searchMode !== "ai" && searchMode !== "semantic";
  const choicesActive = choicesAdmitted && filtersOpen && showMetadataFilters;
  const choiceRead = useQuery({
    queryKey: choicesKey,
    enabled: choicesActive,
    retry: retryAuthorizedRead,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!owner?.isLive()) throw new DOMException("Read retired", "AbortError");
      const result = await readJson<{ success: true; data: unknown }>("dms-list-choices", {}, signal);
      if (!owner.isLive()) throw new DOMException("Read retired", "AbortError");
      return dmsListChoicesSchema.parse(result.data);
    },
  });
  useLayoutEffect(() => {
    if (!choicesActive || !owner) return;
    return () => { void owner.client.cancelQueries({ queryKey: choicesKey, exact: true }); };
  }, [choicesActive, owner, choicesKey]);
  const choices = choicesAdmitted && !choiceRead.isError ? choiceRead.data : undefined;
  // The counted page can supply a selected label before the catalogue opens.
  const activeTypeLabel = table.rows.find(row => row.document_type_id === filterType)?.document_type?.name_en;
  const activeCategoryLabel = table.rows.find(row => row.category_id === filterCategory)?.category?.name_en;
  const typeOptions = useMemo(() => taxonomyOptions(choices?.documentTypes ?? [], filterType, activeTypeLabel), [choices, filterType, activeTypeLabel]);
  const categoryOptions = useMemo(() => taxonomyOptions(choices?.categories ?? [], filterCategory, activeCategoryLabel), [choices, filterCategory, activeCategoryLabel]);
  const statusOptions: ERPComboboxOption[] = useMemo(
    () => DMS_STATUS_FILTER_VALUES.map((s) => ({ value: s, label: dmsStatusFilterLabel(s) })),
    []
  );
  const confidentialityOptions: ERPComboboxOption[] = useMemo(
    () => DMS_CONFIDENTIALITY_FILTER_VALUES.map((c) => ({ value: c, label: c.charAt(0).toUpperCase() + c.slice(1) })),
    []
  );

  return (
    <QueryReadBoundary queries={[uiReadDocuments]}><div className="space-y-4">
      <div className="space-y-1">
        <Button type="button" variant="outline" size="sm" aria-pressed={lifecycleMode} onClick={()=>{setLifecycleMode(!lifecycleMode);table.setPage(1);}}>
          {lifecycleMode?"Show active collection":"Show lifecycle, including historical documents"}
        </Button>
        <p className="text-xs text-muted-foreground">{lifecycleMode?"Lifecycle view includes archived and replaced records. Search and filters run before server pagination. Open a document’s Lifecycle section for the next step and queue links.":"Active collection. Use lifecycle view to include archived and replaced records; uploads not yet saved as documents remain in Upload Inbox."}</p>
      </div>
      {/* Row 1: Search */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Search mode selector */}
        <Select value={searchMode} onValueChange={(v) => {
          searchEpoch.current++;
          setFiltersOpen(false);
          setSearchMode(v as SearchMode);
          setAiLoading(false);
          setSemanticLoading(false);
          setAiIntent(null);
          setAiResults(null);
          setAiError(null);
          setSemanticResults(null);
          setSemanticError(null);
        }}>
          <SelectTrigger aria-label="Document search mode" className="h-8 w-[160px] text-xs gap-1 shrink-0">
            {searchMode === "ai" && <Sparkles className="h-3 w-3 text-purple-500" />}
            {searchMode === "semantic" && <Compass className="h-3 w-3 text-sky-500" />}
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">Auto</SelectItem>
            <SelectItem value="quick">Quick</SelectItem>
            <SelectItem value="safe">Safe Search</SelectItem>
            <SelectItem value="content">Content Search</SelectItem>
            <SelectItem value="ai">
              <span className="flex items-center gap-1.5">
                <Sparkles className="h-3 w-3 text-purple-500" />
                AI Search
              </span>
            </SelectItem>
            <SelectItem value="semantic">
              <span className="flex items-center gap-1.5">
                <Compass className="h-3 w-3 text-sky-500" />
                Semantic Search
              </span>
            </SelectItem>
          </SelectContent>
        </Select>

        {searchMode === "semantic" ? (
          <div className="flex flex-1 gap-2 min-w-[300px]">
            <Input
              placeholder="Describe what you're looking for, e.g. 'documents similar to a trade licence'"
              value={semanticQuery}
              onChange={(e) => {searchEpoch.current++;setSemanticQuery(e.target.value);setSemanticResults(null);setSemanticLoading(false);}}
              onKeyDown={(e) => e.key === "Enter" && !semanticLoading && handleSemanticSearch()}
              className="h-8 text-sm flex-1"
            />
            <Button
              size="sm"
              onClick={handleSemanticSearch}
              disabled={semanticLoading || !semanticQuery.trim()}
              className="gap-1.5 shrink-0"
            >
              {semanticLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Compass className="h-3.5 w-3.5" />
              )}
              Search
            </Button>
          </div>
        ) : searchMode === "ai" ? (
          <div className="flex flex-1 gap-2 min-w-[300px]">
            <Input
              placeholder="Ask a question, e.g. 'expired passports' or 'people who passed offshore medical'"
              value={aiQuestion}
              onChange={(e) => {searchEpoch.current++;setAiQuestion(e.target.value);setAiResults(null);setAiIntent(null);setAiLoading(false);}}
              onKeyDown={(e) => e.key === "Enter" && !aiLoading && handleAiSearch()}
              className="h-8 text-sm flex-1"
            />
            <Button
              size="sm"
              onClick={()=>void handleAiSearch()}
              disabled={aiLoading || !aiQuestion.trim()}
              className="gap-1.5 shrink-0"
            >
              {aiLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              Search
            </Button>
          </div>
        ) : (
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Search by number, title, description..."
              aria-label="Search documents"
              value={search}
              onChange={(e) => { setSearch(e.target.value); table.setPage(1); }}
              className="pl-8 h-8 text-sm"
            />
          </div>
        )}

        {comparisonOpen&&<DmsDocumentComparison sources={comparisonIds.map(documentId=>({documentId}))} onClose={()=>setComparisonOpen(false)}/>}
        <div className="ml-auto flex flex-wrap items-center gap-2 max-w-full">
          {canDownload&&searchMode!=='ai'&&searchMode!=='semantic'&&<Button type="button" size="sm" variant="outline" disabled={!selectedDownloadIds.length||uiReadDocuments.isBusy||zip.busy} onClick={()=>void zip.download(async()=>{const result=await getSelectedDmsDownloadFiles(selectedDownloadIds);if(!result.success)throw Error(result.error);return result.files;})}>Download selected ZIP ({selectedDownloadIds.length})</Button>}
          {comparisonIds.length>0&&<Button type="button" variant="outline" size="sm" disabled={comparisonIds.length!==2} onClick={()=>setComparisonOpen(true)}>Compare selected ({comparisonIds.length}/2)</Button>}
          <Button variant="outline" size="sm" aria-label="Refresh documents" onClick={() => {void uiReadDocuments.refetch();}} disabled={isPending||uiReadDocuments.isBusy}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {canCreate && (
            <Button size="sm" onClick={openNewDocument} className="gap-1.5">
              <Plus className="h-3.5 w-3.5" />
              New Document
            </Button>
          )}
        </div>
      </div>

      {showMetadataFilters && <div className="flex flex-wrap gap-2 items-center">
        <EditColumns columns={columnState.columns} defaults={columnState.defaults} onApply={columnState.setColumns} />
        <WorklistFitControl viewport={viewport} />
        <EditFilters scopeLabel="Filters apply to permitted document records before pagination. Retained filters also constrain AI and semantic results."
          onOpenChange={setFiltersOpen}
          definitions={[
            {id:"type",label:"Type",type:"select",options:typeOptions,disabled:!choices},
            {id:"category",label:"Category",type:"select",options:categoryOptions,disabled:!choices},
            {id:"status",label:"Status",type:"select",options:statusOptions.map(o=>({value:String(o.value),label:o.label}))},
            {id:"confidentiality",label:"Confidentiality",type:"select",options:confidentialityOptions.map(o=>({value:String(o.value),label:o.label}))},
            {id:"expiry",label:"Expiry",type:"select",options:DMS_EXPIRY_FILTER_OPTIONS.map(o=>({value:String(o.value),label:o.label}))}
          ]}
          values={{type:filterType == null ? "" : String(filterType),category:filterCategory == null ? "" : String(filterCategory),status:filterStatus ?? "",confidentiality:filterConfidentiality ?? "",expiry:filterExpiry ?? ""}}
          onApply={values=>{setFilterType(values.type ? Number(values.type):null);setFilterCategory(values.category ? Number(values.category):null);setFilterStatus(values.status || null);setFilterConfidentiality(values.confidentiality || null);setFilterExpiry(values.expiry || null);table.setPage(1);}}>
          {choiceRead.isFetching && !choices && <p role="status" className="mb-3 text-sm text-muted-foreground">Loading document types and categories…</p>}
          {!choiceRead.isFetching && choiceRead.isError && <div className="mb-3 flex flex-wrap items-center gap-2 text-sm" role="alert">
            <p>Document types and categories could not be loaded.</p>
            <Button type="button" size="sm" variant="outline" onClick={() => { if (choicesActive) void choiceRead.refetch(); }}>Retry filter choices</Button>
          </div>}
        </EditFilters>
      </div>}

      {/* Search mode helper text */}
      {searchMode !== "auto" && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-0.5">
          {searchMode === "quick" && (
            <>
              <Search className="h-3 w-3 shrink-0" />
              <span>
                <strong>Quick:</strong> Searches permitted metadata with shared person and document-type matching.
              </span>
            </>
          )}
          {searchMode === "safe" && (
            <>
              <Search className="h-3 w-3 shrink-0" />
              <span>
                <strong>Safe Search:</strong> Searches title, description, and AI summary using full-text search.
              </span>
            </>
          )}
          {searchMode === "content" && (
            <>
              <Search className="h-3 w-3 shrink-0" />
              <span>
                <strong>Content Search:</strong> Searches extracted document text (OCR / uploaded content).
                Metadata and extracted-text matches retain the same permissions and filters.
              </span>
            </>
          )}
          {searchMode === "ai" && (
            <>
              <Sparkles className="h-3 w-3 shrink-0 text-purple-500" />
              <span>
                <strong>AI Search:</strong> Understands a natural-language question and returns matched documents
                with a reason. Matches come from permitted database records; review their source documents.
              </span>
            </>
          )}
          {searchMode === "semantic" && (
            <>
              <Compass className="h-3 w-3 shrink-0 text-sky-500" />
              <span>
                <strong>Semantic Search:</strong> Finds documents by meaning, not keywords, using AI summary
                embeddings. Results are ranked by similarity — the original documents remain the source of truth.
              </span>
            </>
          )}
        </div>
      )}

      {/* AI Search Results Panel */}
      {searchMode === "ai" && (
        <div className="space-y-3">
          {aiError && (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
              {aiError}
            </div>
          )}

          {aiLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
              <Loader2 className="h-4 w-4 animate-spin text-purple-500" />
              Extracting intent and searching…
            </div>
          )}

          {aiIntent && !aiLoading && (
            <div className="rounded-md border border-purple-200/50 bg-purple-50/30 dark:bg-purple-950/10 px-4 py-2">
              <button
                type="button"
                className="flex items-center gap-1.5 text-xs text-purple-700 dark:text-purple-400 font-medium w-full"
                onClick={() => setShowIntent((v) => !v)}
              >
                <Sparkles className="h-3 w-3" />
                Intent extracted
                {showIntent ? <ChevronUp className="h-3 w-3 ml-auto" /> : <ChevronDown className="h-3 w-3 ml-auto" />}
              </button>
              {showIntent && (
                <div className="mt-2 text-xs text-muted-foreground space-y-0.5">
                  {aiIntent.keywords?.length > 0 && (
                    <div><span className="font-medium">Keywords:</span> {aiIntent.keywords.join(", ")}</div>
                  )}
                  {aiIntent.document_type_hint && (
                    <div><span className="font-medium">Type:</span> {aiIntent.document_type_hint}</div>
                  )}
                  {aiIntent.expiry_state && (
                    <div><span className="font-medium">Expiry:</span> {aiIntent.expiry_state.replace("_", " ")}</div>
                  )}
                  {aiIntent.risk_hint && (
                    <div><span className="font-medium">Risk:</span> {aiIntent.risk_hint}</div>
                  )}
                  {aiIntent.outcome_hint && (
                    <div><span className="font-medium">Outcome:</span> {aiIntent.outcome_hint}</div>
                  )}
                  {aiIntent.party_name_hint && (
                    <div><span className="font-medium">Party:</span> {aiIntent.party_name_hint}</div>
                  )}
                </div>
              )}
            </div>
          )}

          {aiResults !== null && !aiLoading && (
            <>
              {aiResults.length === 0 ? (
                <div className="text-center py-8 text-sm text-muted-foreground">
                  <Sparkles className="h-8 w-8 mx-auto mb-2 opacity-20 text-purple-400" />
                  No documents found matching your question.
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    Showing {aiResults.length} of {aiTotal} permitted documents
                  </p>
                  {aiTotal>25&&<div className="flex items-center gap-2"><Button variant="outline" size="sm" disabled={aiLoading||aiPage===1} onClick={()=>void handleAiSearch(aiPage-1,true)}>Previous</Button><span className="text-xs">Page {aiPage} of {Math.ceil(aiTotal/25)}</span><Button variant="outline" size="sm" disabled={aiLoading||aiPage*25>=aiTotal} onClick={()=>void handleAiSearch(aiPage+1,true)}>Next</Button></div>}
                  {aiResults.map((r) => (
                    <div
                      key={r.documentId}
                      className="rounded-md border border-border bg-card hover:bg-muted/20 transition-colors p-3 cursor-pointer"
                      onClick={() => openDocument(r.documentId)}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-xs text-primary font-medium">{r.documentNo}</span>
                            <span className="font-medium text-sm truncate">{r.title}</span>
                            {r.riskLevel && r.riskLevel !== "none" && (
                              <DmsRiskBadge level={r.riskLevel} />
                            )}
                          </div>
                          {r.aiSummarySnippet && (
                            <p className="text-xs text-muted-foreground mt-0.5 italic line-clamp-2">
                              {r.aiSummarySnippet}
                            </p>
                          )}
                          <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground flex-wrap">
                            <span className="text-purple-600 dark:text-purple-400 font-medium">
                              {r.matchReason}
                            </span>
                            {r.completenessScore !== null && (
                              <span>Completeness: {r.completenessScore}%</span>
                            )}
                            {r.expiryDate && (
                              <span>Expiry: {format(parseISO(r.expiryDate), "dd MMM yyyy")}</span>
                            )}
                          </div>
                        </div>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-11 w-11 sm:h-8 sm:w-8 shrink-0"
                          onClick={(e) => { e.stopPropagation(); openDocument(r.documentId); }}
                        >
                          <ExternalLink className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {aiResults === null && !aiLoading && !aiError && (
            <div className="text-center py-8 text-sm text-muted-foreground">
              <Sparkles className="h-8 w-8 mx-auto mb-2 opacity-20 text-purple-400" />
              Type a question above and press Search or Enter.
            </div>
          )}
        </div>
      )}

      {/* Semantic Search Results Panel (DMS 12.5) */}
      {searchMode === "semantic" && (
        <div className="space-y-3">
          {semanticError && (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
              {semanticError}
            </div>
          )}

          {semanticLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
              <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
              Embedding your query and searching by meaning…
            </div>
          )}

          {semanticResults !== null && !semanticLoading && (
            <>
              {semanticResults.length === 0 ? (
                <div className="text-center py-8 text-sm text-muted-foreground">
                  <Compass className="h-8 w-8 mx-auto mb-2 opacity-20 text-sky-400" />
                  No semantically similar documents found. Documents need a generated embedding to appear here.
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    Found {semanticResults.length} similar document{semanticResults.length !== 1 ? "s" : ""}
                  </p>
                  {semanticResults.map((r) => (
                    <div
                      key={r.documentId}
                      className="rounded-md border border-border bg-card hover:bg-muted/20 transition-colors p-3 cursor-pointer"
                      onClick={() => openDocument(r.documentId)}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-xs text-primary font-medium">{r.documentNo}</span>
                            <span className="font-medium text-sm truncate">{r.title}</span>
                            <Badge variant="outline" className="text-[9px] px-1 py-0 border-sky-400 text-sky-600">
                              {Math.round(r.similarity * 100)}% match
                            </Badge>
                            {r.riskLevel && r.riskLevel !== "none" && (
                              <DmsRiskBadge level={r.riskLevel} />
                            )}
                          </div>
                          {r.aiSummarySnippet && (
                            <p className="text-xs text-muted-foreground mt-0.5 italic line-clamp-2">
                              {r.aiSummarySnippet}
                            </p>
                          )}
                          {r.chunkSnippet && (
                            <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                              {r.chunkSnippet}
                            </p>
                          )}
                          <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground flex-wrap">
                            <span className="text-sky-600 dark:text-sky-400 font-medium">{r.matchReason}</span>
                            {r.searchMode === "chunk" && (
                              <Badge variant="outline" className="text-[9px] px-1 py-0 border-purple-400 text-purple-600">
                                Chunk match
                              </Badge>
                            )}
                            {r.completenessScore !== null && (
                              <span>Completeness: {r.completenessScore}%</span>
                            )}
                            {r.expiryDate && (
                              <span>Expiry: {format(parseISO(r.expiryDate), "dd MMM yyyy")}</span>
                            )}
                          </div>
                        </div>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-11 w-11 sm:h-8 sm:w-8 shrink-0"
                          onClick={(e) => { e.stopPropagation(); openDocument(r.documentId); }}
                        >
                          <ExternalLink className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {semanticResults === null && !semanticLoading && !semanticError && (
            <div className="text-center py-8 text-sm text-muted-foreground">
              <Compass className="h-8 w-8 mx-auto mb-2 opacity-20 text-sky-400" />
              Describe what you&apos;re looking for above and press Search or Enter.
            </div>
          )}
        </div>
      )}

      {/* Table */}
      {canDownload&&<div className="text-xs text-muted-foreground">Select documents on this page to download their current originals and attachments. ZIP limit: 25 documents, 50 files, 100 MB.{zip.progress&&<p role="status">{zip.progress}</p>}{zip.error&&<p role="alert" className="text-destructive">{zip.error}</p>}{zip.busy&&<Button type="button" size="sm" variant="ghost" onClick={zip.cancel}>Cancel download</Button>}</div>}
      {searchMode !== "ai" && searchMode !== "semantic" && (<>
      {uiReadDocuments.isBusy && <DmsLoadingStatus label={table.rows.length ? "Refreshing documents…" : "Loading documents…"} />}
      <WorklistScrollRegion attach={viewport.attachViewport} aria-label="Scrollable documents" aria-busy={uiReadDocuments.isBusy} inert={uiReadDocuments.isBusy||undefined} className="rounded-md border border-border">
        <table aria-label="Documents" className="w-full text-sm table-fixed" {...viewport.tableProps}>
          <WorklistColgroup viewport={viewport} />
          <thead>
            <ConfiguredRow columns={columnState.columns} className="border-b border-border bg-muted/30">
              {canDownload&&<th data-column="selection" className="px-3 py-2"><Checkbox aria-label="Select this page for ZIP" disabled={zip.busy||uiReadDocuments.isBusy} checked={table.rows.length>0&&selectedDownloadIds.length===table.rows.length} onCheckedChange={checked=>setDownloadSelection({key:selectionKey,ids:checked?table.rows.map(doc=>doc.id):[]})}/></th>}
              <SortColHeader data-column="docNo" field="document_no" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="px-3 py-2 text-muted-foreground font-medium" width={colWidths.docNo}>Doc No</SortColHeader>
              <SortColHeader data-column="title" field="title" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="px-3 py-2 text-muted-foreground font-medium" width={colWidths.title}>Title</SortColHeader>
              <SortColHeader data-column="type" field="document_type" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="px-3 py-2 text-muted-foreground font-medium" width={colWidths.type}>Type</SortColHeader>
              <SortColHeader data-column="status" field="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="px-3 py-2 text-muted-foreground font-medium" width={colWidths.status}>Status</SortColHeader>
              <SortColHeader data-column="expiry" field="expiry_date" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="px-3 py-2 text-muted-foreground font-medium" width={colWidths.expiry}>Expiry</SortColHeader>
              <SortColHeader data-column="tags" field="tags" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="px-3 py-2 text-muted-foreground font-medium" width={colWidths.tags}>Tags</SortColHeader>
              <th className="px-3 py-2 text-right font-medium">Actions</th>
            </ConfiguredRow>
          </thead>
          <tbody>
            {table.rows.length === 0 ? (
              <tr>
                <td colSpan={columnState.visible.length + 1} className="text-center py-10 text-muted-foreground">
                  <div className="flex flex-col items-center gap-2">
                    <FileText className="h-8 w-8 opacity-30" />
                    {!uiReadDocuments.isBusy && <p className="text-sm">No documents found</p>}
                    {canCreate && (
                      <Button size="sm" variant="outline" onClick={openNewDocument} className="mt-1 gap-1.5">
                        <Plus className="h-3.5 w-3.5" /> Create first document
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              table.rows.map((doc) => (
                <ConfiguredRow columns={columnState.columns} key={doc.id} className="border-b border-border hover:bg-muted/20 transition-colors">
                  {canDownload&&<td data-column="selection" className="px-3 py-2"><Checkbox aria-label={`Select ${doc.document_no} for ZIP`} disabled={zip.busy} checked={selectedDownloadIds.includes(doc.id)} onCheckedChange={checked=>setDownloadSelection({key:selectionKey,ids:checked?[...selectedDownloadIds,doc.id]:selectedDownloadIds.filter(id=>id!==doc.id)})}/></td>}
                  <td data-column="docNo" className="px-3 py-2 font-mono font-medium text-primary overflow-hidden">
                    <button
                      type="button"
                      onClick={() => openDocument(doc.id)}
                      className="hover:underline block max-w-full"
                    >
                      {doc.document_no}
                    </button>
                  </td>
                  <td data-column="title" className="px-3 py-2 overflow-hidden">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate min-w-0 flex-1 font-medium">{doc.title}</span>
                      {doc.is_archived && (
                        <Badge variant="outline" className="text-[9px] px-1 py-0 text-muted-foreground shrink-0">
                          Archived
                        </Badge>
                      )}
                      {doc.ai_risk_level && doc.ai_risk_level !== "none" && (
                        <DmsRiskBadge level={doc.ai_risk_level} />
                      )}
                    </div>
                    {/* AI summary secondary line (redacted for confidential if server already replaced it) */}
                    {doc.ai_summary && doc.ai_summary_status === "complete" && (
                      <p className="text-muted-foreground truncate mt-0.5 italic">
                        {doc.ai_summary}
                      </p>
                    )}
                    {!doc.ai_summary && doc.description && (
                      <p className="text-muted-foreground truncate mt-0.5">{doc.description}</p>
                    )}
                    {lifecycleMode && <div className="mt-1 text-xs whitespace-normal space-y-1"><p>Next: {documentLifecycle(doc).next}</p>{documentLifecycle(doc).blocker&&<p className="text-muted-foreground">Blocked: {documentLifecycle(doc).blocker}</p>}</div>}
                  </td>
                  <td data-column="type" className="px-3 py-2 text-muted-foreground truncate">
                    {doc.document_type?.name_en ?? "—"}
                  </td>
                  <td data-column="status" className="px-3 py-2">
                    <DmsDocumentStatusBadge status={doc.status} />
                    {lifecycleMode && <p className="mt-1 text-xs" title={`${documentLifecycle(doc).next} ${documentLifecycle(doc).blocker??""}`}>{documentLifecycle(doc).stage}<span className="block text-muted-foreground">{documentLifecycle(doc).owner}</span></p>}
                  </td>
                  <td data-column="expiry" className="px-3 py-2">
                    {doc.expiry_date ? (
                      <div className="space-y-0.5">
                        <DmsExpiryBadge expiryDate={doc.expiry_date} asOf={today} />
                        <div className="text-[10px] text-muted-foreground">
                          {format(parseISO(doc.expiry_date), "dd MMM yyyy")}
                        </div>
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td data-column="tags" className="px-3 py-2">
                    {doc.tags && doc.tags.length > 0 ? (
                      <div className="flex flex-wrap gap-0.5">
                        {doc.tags.slice(0, 2).map((t) => (
                          <Badge
                            key={t.tag_id}
                            variant="outline"
                            className="text-[9px] px-1 py-0"
                            style={t.tag?.color_hex ? { borderColor: t.tag.color_hex, color: t.tag.color_hex } : undefined}
                          >
                            {t.tag?.tag_name ?? t.tag_id}
                          </Badge>
                        ))}
                        {doc.tags.length > 2 && (
                          <span className="text-[9px] text-muted-foreground">+{doc.tags.length - 2}</span>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td data-worklist-actions className="px-3 py-2">
                    <div className="flex items-center gap-1 justify-end">
                      <input type="checkbox" aria-label={`Select ${doc.document_no} for comparison`} checked={comparisonIds.includes(doc.id)} disabled={!comparisonIds.includes(doc.id)&&comparisonIds.length>=2} onChange={e=>setComparisonIds(ids=>e.target.checked?[...ids,doc.id]:ids.filter(id=>id!==doc.id))}/>
                      <Button aria-label="Open"
                        size="icon"
                        variant="ghost"
                        className="h-11 w-11 sm:h-8 sm:w-8"
                        onClick={() => openDocument(doc.id)}
                        title="Open"
                      >
                        <ExternalLink className="h-3 w-3" />
                      </Button>
                      {canArchive && (
                        <Button aria-label={doc.is_archived ? "Unarchive" : "Archive"}
                          size="icon"
                          variant="ghost"
                          className="h-11 w-11 sm:h-8 sm:w-8"
                          onClick={() => handleArchive(doc)}
                          disabled={isPending}
                          title={doc.is_archived ? "Unarchive" : "Archive"}
                        >
                          {doc.is_archived ? (
                            <ArchiveX className="h-3 w-3" />
                          ) : (
                            <Archive className="h-3 w-3" />
                          )}
                        </Button>
                      )}
                    </div>
                  </td>
                </ConfiguredRow>
              ))
            )}
          </tbody>
        </table>
        <TablePagination
          page={table.page}
          totalPages={table.totalPages}
          onPage={table.setPage}
          pageSize={table.pageSize}
          onPageSize={table.setPageSize}
          total={table.total}
        />
      </WorklistScrollRegion>
      </>)}

      {searchMode !== "ai" && searchMode !== "semantic" && (
        <div className="text-xs text-muted-foreground">
          {!uiReadDocuments.isBusy && `${table.total} permitted document${table.total!==1?"s":""}; search, filters and sorting apply across all pages.`}
        </div>
      )}


    </div></QueryReadBoundary>
  );
}
