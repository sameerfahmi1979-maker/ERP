"use client";

import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {useQueryClient} from "@tanstack/react-query";
import type {AuthContext} from "@/lib/rbac/check";
import {dmsBrowserIdentity, dmsBrowserRowSchema, dmsBrowserSearchCriteria, type DmsBrowserResponse} from "@/lib/reads/dms-browser-schema";
import {dmsBrowserPrefix, useDmsBrowserRead, useDmsBrowserSearch} from "@/hooks/use-dms-browser";
import {DmsBrowserSearchBar} from "./dms-browser-search-bar";
import {DmsBrowserFilterBar, DEFAULT_FILTERS, type DmsBrowserActiveFilters} from "./dms-browser-filter-bar";
import {DmsBrowserResultsList} from "./dms-browser-results-list";
import {DmsBrowserPreview} from "./dms-browser-preview";
import {DmsBrowserResizeHandle} from "./dms-browser-resize-handle";
import {DmsBrowserIntentBanner} from "./dms-browser-intent-banner";
import type {DmsBrowserDocument} from "@/server/actions/dms/browser";
import {askDmsDocumentsQuestion} from "@/server/actions/dms/ai-search";
import {filterSearchCandidateIds} from "@/server/actions/ai/search-candidates";
import {semanticSearchDmsDocuments} from "@/server/actions/dms/semantic-search";
import type {DmsAiSearchResult, DmsSemanticSearchResult, DmsSearchIntent} from "@/lib/dms/ai/types";
import {DmsLoadingStatus} from "@/features/dms/dms-loading-status";

const COL_WIDTH_KEY = "dms-browser-col-widths-v1", COL_DEFAULT = 380, COL_MIN = 280, COL_MAX = 640;
const PAGE_SIZE = 25, AI_WORD_THRESHOLD = 4;
type ProviderRequest<T> = { response: Promise<T>; settled: boolean };
function reuseProviderRequest<T>(requests: Map<string, ProviderRequest<T>>, key: string, start: () => Promise<T>): Promise<T> {
  const existing = requests.get(key);
  if (existing) return existing.response;
  const request: ProviderRequest<T> = { response: start(), settled: false };
  requests.set(key, request);
  const settle = () => {
    request.settled = true;
    const completed = [...requests].filter(([, entry]) => entry.settled);
    for (const [oldest] of completed.slice(0, Math.max(0, completed.length - 10))) requests.delete(oldest);
  };
  void request.response.then(settle, settle);
  return request.response;
}
function searchKey(query: string, filters: DmsBrowserActiveFilters) {
  return JSON.stringify([query.trim(), [...new Set(filters.documentTypeIds)].sort((a, b) => a - b),
    filters.status, filters.issueDateFrom, filters.issueDateTo, filters.linkedEntityType, filters.semanticOn]);
}
function loadColWidth(): number {
  if (typeof window === "undefined") return COL_DEFAULT;
  try {const saved = JSON.parse(localStorage.getItem(COL_WIDTH_KEY) ?? "null"); if (typeof saved === "number" && saved >= COL_MIN && saved <= COL_MAX) return saved;} catch { /* Display preference only. */ }
  return COL_DEFAULT;
}
function retainColWidth(width: number) {
  try { localStorage.setItem(COL_WIDTH_KEY, JSON.stringify(width)); } catch { /* Optional display preference. */ }
  return width;
}
function suggestion(r: DmsAiSearchResult | DmsSemanticSearchResult, excerpt: string | null): DmsBrowserDocument {
  return {...dmsBrowserRowSchema.parse({id: r.documentId, documentNo: r.documentNo, title: r.title, typeNameEn: null, typeCode: null,
    status: "active", issueDate: null, expiryDate: r.expiryDate ?? null, matchSource: "metadata", contentExcerpt: excerpt?.slice(0, 120) ?? null}), files: []};
}
function ReadNotice({children, retry, label}: {children: React.ReactNode; retry?: () => void; label?: string}) {
  return <div role="alert" className="p-4 text-sm space-y-2"><p>{children}</p>{retry && <button className="underline" onClick={retry}>{label}</button>}</div>;
}
function isAvailableFilePage(value: DmsBrowserResponse | undefined): value is Extract<DmsBrowserResponse, {document: unknown}> {
  return value?.availability === "available" && "document" in value;
}

/** A changed account or assignment scope remounts every selected record and
 * provider callback. Query caches are independently retired by the read hooks. */
export function DmsBrowserPageClient({authContext}: {authContext: AuthContext}) {
  return <BrowserSession key={dmsBrowserIdentity(authContext)} authContext={authContext}/>;
}
function BrowserSession({authContext}: {authContext: AuthContext}) {
  const queryClient = useQueryClient(), identity = dmsBrowserIdentity(authContext);
  const [leftWidth, setLeftWidth] = useState(loadColWidth);
  const isDragging = useRef(false), dragStartX = useRef(0), dragStartWidth = useRef(0);
  const handleResizeMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    isDragging.current = true; dragStartX.current = e.clientX; dragStartWidth.current = leftWidth;
    document.body.style.userSelect = "none"; document.body.style.cursor = "col-resize";
  }, [leftWidth]);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {if (isDragging.current) setLeftWidth(Math.min(COL_MAX, Math.max(COL_MIN, dragStartWidth.current + e.clientX - dragStartX.current)));};
    const onUp = () => {
      if (!isDragging.current) return;
      isDragging.current = false; document.body.style.userSelect = ""; document.body.style.cursor = "";
      setLeftWidth(retainColWidth);
    };
    document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp);
    return () => {document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); if (isDragging.current) {document.body.style.userSelect = ""; document.body.style.cursor = "";}};
  }, []);

  const [currentQuery, setCurrentQuery] = useState(""), [filters, setFilters] = useState<DmsBrowserActiveFilters>(DEFAULT_FILTERS);
  const [selectedId, setSelectedId] = useState<number | null>(null), [fileOffset, setFileOffset] = useState(0), [accessDenied, setAccessDenied] = useState(false);
  const [aiIntent, setAiIntent] = useState<DmsSearchIntent | null>(null), [aiRows, setAiRows] = useState<DmsBrowserDocument[]>([]), [semanticRows, setSemanticRows] = useState<DmsBrowserDocument[]>([]);
  const [isAiSearching, setIsAiSearching] = useState(false), [providerFailed, setProviderFailed] = useState(false);
  const epoch = useRef(0), mounted = useRef(true);
  const lastSearch = useRef(searchKey("", DEFAULT_FILTERS));
  const aiRequests = useRef(new Map<string, ProviderRequest<Awaited<ReturnType<typeof askDmsDocumentsQuestion>>>>());
  const semanticRequests = useRef(new Map<string, ProviderRequest<Awaited<ReturnType<typeof semanticSearchDmsDocuments>>>>());
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  const onDenied = useCallback(() => {
    aiRequests.current.clear(); semanticRequests.current.clear();
    epoch.current++; setAccessDenied(true); setSelectedId(null); setAiRows([]); setSemanticRows([]); setAiIntent(null); setIsAiSearching(false);
    const queryKey = dmsBrowserPrefix(identity); void queryClient.cancelQueries({queryKey}); queryClient.removeQueries({queryKey});
  }, [identity, queryClient]);
  const hasQuery = currentQuery.trim().length > 0 || Object.values(filters).some(v => Array.isArray(v) ? v.length > 0 : !!v);
  const parsed = dmsBrowserSearchCriteria.safeParse({operation: "search", query: currentQuery, documentTypeIds: filters.documentTypeIds, status: filters.status,
    issueDateFrom: filters.issueDateFrom, issueDateTo: filters.issueDateTo, linkedEntityType: filters.linkedEntityType, limit: PAGE_SIZE});
  const types = useDmsBrowserRead(authContext, {operation: "types"}, {enabled: !accessDenied, onDenied});
  const search = useDmsBrowserSearch(authContext, parsed.success ? parsed.data : dmsBrowserSearchCriteria.parse({operation: "search"}), {enabled: !accessDenied && hasQuery && parsed.success, onDenied});
  const visible = !accessDenied && parsed.success && search.data?.availability === "available";
  const rows: DmsBrowserDocument[] = visible ? search.data!.rows.map(row => ({...row, files: []})) : [];
  const seen = new Set(rows.map(row => row.id));
  const additions = visible ? [...aiRows, ...semanticRows].filter(row => {if (seen.has(row.id)) return false; seen.add(row.id); return true;}) : [];
  const selected = [...rows, ...additions].find(row => row.id === selectedId);
  const files = useDmsBrowserRead(authContext, {operation: "files", documentId: selectedId ?? 1, includeTags: true, offset: fileOffset, limit: PAGE_SIZE}, {enabled: !!selected && visible, onDenied});
  const fileResponse = files.data;
  const filePage = isAvailableFilePage(fileResponse) ? fileResponse : undefined;
  const selectedDocumentId = selected?.id ?? null;
  const selectedDoc: DmsBrowserDocument | null = useMemo(() => selectedDocumentId !== null && filePage
    ? {...filePage.document, files: filePage.rows} : null, [selectedDocumentId, filePage]);
  // Retain the choice while a refresh is pending, but retire it once the fresh
  // complete result no longer contains it. Reappearance must not auto-open it.
  if (selectedId !== null && visible && !selected) {setSelectedId(null); setFileOffset(0);}

  // Existing paid-provider actions/thresholds are unchanged. They are additive
  // top-N suggestions, never part of the exact metadata/content total. No retry.
  const runProviders = useCallback((query: string, active: DmsBrowserActiveFilters, token: number) => {
    const current = () => mounted.current && epoch.current === token;
    const constrain=async<T extends DmsAiSearchResult|DmsSemanticSearchResult>(rows:T[],mode:"content"|"semantic"="content")=>{
      if(!current()||!rows.length)return [];
      const allowed=await filterSearchCandidateIds({query,mode,candidateIds:rows.map(r=>r.documentId),filters:{documentTypeIds:active.documentTypeIds,status:active.status&&active.status!=="all"?active.status:undefined,issueFrom:active.issueDateFrom||undefined,issueTo:active.issueDateTo||undefined,linkedType:active.linkedEntityType||undefined}});
      if(!allowed.success||!allowed.data)throw Error("Suggestion scope unavailable");
      return current()?rows.filter(r=>allowed.data!.includes(r.documentId)):[];
    };
    if (query.trim().split(/\s+/).filter(Boolean).length >= AI_WORD_THRESHOLD) {
      setIsAiSearching(true);
      const key = query.trim();
      const request = reuseProviderRequest(aiRequests.current, key, () => askDmsDocumentsQuestion(key));
      void request.then(async result => {
        if (!current()) return;
        if (result.success && result.data) {const rows=await constrain(result.data.results);if(current()){setAiRows(rows.map(row => suggestion(row, row.matchReason || row.contentSnippet))); setAiIntent(result.data.intent);}} else setProviderFailed(true);
      }).catch(() => {if (current()) setProviderFailed(true);}).finally(() => {if (current()) setIsAiSearching(false);});
    }
    if (active.semanticOn && query.trim()) {
      const key = query.trim();
      const request = reuseProviderRequest(semanticRequests.current, key, () => semanticSearchDmsDocuments(key));
      void request.then(async result => {
        if (!current()) return;
        if (result.success && result.data) {const rows=await constrain(result.data,"semantic");if(current())setSemanticRows(rows.map(row => suggestion(row, row.aiSummarySnippet || row.matchReason)));} else setProviderFailed(true);
      }).catch(() => {if (current()) setProviderFailed(true);});
    }
  }, []);
  const change = useCallback((query: string, active: DmsBrowserActiveFilters) => {
    const key = searchKey(query, active);
    if (key === lastSearch.current) return;
    lastSearch.current = key;
    const token = ++epoch.current;
    setCurrentQuery(query); setFilters(active); setSelectedId(null); setFileOffset(0); setAiRows([]); setSemanticRows([]); setAiIntent(null); setIsAiSearching(false); setProviderFailed(false);
    if (!accessDenied && query.trim().length <= 200) runProviders(query, active, token);
  }, [accessDenied, runProviders]);
  const selectDocument = (row: DmsBrowserDocument) => {setSelectedId(row.id); setFileOffset(0);};
  const typeRows = types.data?.availability === "available" ? types.data.rows : [];

  return <div className="flex min-w-0 flex-col rounded-lg border bg-background lg:h-[calc(100vh-190px)] lg:min-h-[480px] lg:flex-row lg:overflow-hidden" suppressHydrationWarning>
    <div className={`flex h-[min(60dvh,440px)] min-h-0 w-full flex-col overflow-hidden border-b border-border/60 lg:h-auto lg:w-[var(--dms-sidebar-width)] lg:shrink-0 lg:border-b-0 lg:border-r ${selected ? "hidden lg:flex" : ""}`}
      style={{"--dms-sidebar-width": `${leftWidth}px`} as React.CSSProperties}>
      <div className="shrink-0">
        {!accessDenied && <DmsBrowserSearchBar onSearch={query => change(query, filters)} isLoading={search.isFetching && !search.isFetchingNextPage} isAiSearching={isAiSearching}/>}
        {types.isError ? <ReadNotice retry={types.retry} label="Retry document types">Document types could not be loaded. Existing search criteria have been retained.</ReadNotice>
          : types.data?.availability === "too_large" ? <ReadNotice>Too many document types to verify safely. Contact your administrator.</ReadNotice>
          : types.data?.availability === "available" ? <DmsBrowserFilterBar docTypes={typeRows} filters={filters} onChange={active => change(currentQuery, active)}/>
          : !accessDenied && !search.isFetching && <DmsLoadingStatus label="Loading document filters…" className="px-3 py-2" />}
      </div>
      {accessDenied || search.denied || types.denied ? <ReadNotice>Access could not be verified. Previous records and previews have been cleared. Reload or sign in again.</ReadNotice>
        : !parsed.success ? <ReadNotice>Search criteria are invalid. Use up to 200 characters and valid dates.</ReadNotice>
        : hasQuery && search.failed ? <ReadNotice retry={search.retry} label="Retry search">Documents could not be completely loaded. Please retry.</ReadNotice>
        : search.data?.availability === "too_large" ? <ReadNotice>Too many matching records to verify safely. Refine your search or filters; no partial results are shown.</ReadNotice>
        : search.data?.availability === "clarification_required" ? <ReadNotice>Choose the exact person or business record, or enter its full name/code. No broader results were returned.</ReadNotice>
        : <>
          <div className="flex-1 min-h-0 overflow-hidden"><DmsBrowserResultsList rows={rows} total={search.data?.totalCount ?? 0} selectedId={selectedId} onSelect={selectDocument}
            isLoading={hasQuery && !search.data && !search.failed} isLoadingMore={search.isFetchingNextPage}
            hasMore={visible && search.hasNextPage} onLoadMore={search.loadMore} query={currentQuery} hasQuery={hasQuery}/></div>
          {visible && (aiIntent || isAiSearching) && <DmsBrowserIntentBanner intent={aiIntent} isLoading={isAiSearching} resultCount={aiRows.length}/>}
          {visible && (additions.length > 0 || providerFailed) && <section aria-label="Limited search suggestions" className="border-t border-border/60 p-3 max-h-48 overflow-y-auto space-y-2">
            <p className="text-xs text-muted-foreground">AI and semantic suggestions are limited to the provider’s top 25 results each and checked against the same search constraints. They are not an exact total.</p>
            {providerFailed && <p role="status" className="text-xs">Some suggestions could not be loaded. The exact search above is unchanged.</p>}
            {additions.map(row => <button key={row.id} onClick={() => selectDocument(row)} className="block text-left text-sm w-full rounded p-2 hover:bg-muted">{row.title}<span className="block text-xs text-muted-foreground">{row.contentExcerpt}</span></button>)}
          </section>}
        </>}
    </div>
    <div className="hidden lg:flex"><DmsBrowserResizeHandle onMouseDown={handleResizeMouseDown} width={leftWidth} min={COL_MIN} max={COL_MAX} onResize={width => setLeftWidth(retainColWidth(width))}/></div>
    <div className={`min-w-0 min-h-0 flex-1 flex-col ${selected ? "flex min-h-[65dvh] lg:min-h-0" : "hidden lg:flex"}`}>
      {selected && <button type="button" className="self-start px-3 py-2 text-sm underline lg:hidden"
        onClick={() => {setSelectedId(null);setFileOffset(0);}}>Back to documents</button>}
      {!visible || !selected ? <DmsBrowserPreview document={null}/>
        : files.isError ? <ReadNotice retry={files.retry} label="Retry files">Document files could not be loaded. Please retry.</ReadNotice>
        : fileResponse?.availability === "unavailable" ? <ReadNotice>This document is no longer available. Search again or choose another result.</ReadNotice>
        : !filePage ? <DmsLoadingStatus label="Loading selected document files…" className="p-4" />
        : fileOffset > 0 && filePage.rows.length === 0 ? <ReadNotice retry={() => setFileOffset(0)} label="First files page">This file page is no longer available. Return to the first page.</ReadNotice>
        : <>
          <div className="flex-1 min-h-0"><DmsBrowserPreview document={selectedDoc} canPreview={filePage.canPreview} canDownload={filePage.canDownload}
            totalFiles={filePage.totalCount} assignedTags={filePage.assignedTags} onRetryTags={files.retry}/></div>
          {filePage.totalCount > PAGE_SIZE && <nav aria-label="Selected document file pages" className="flex items-center justify-between border-t p-2 text-sm">
            <button disabled={fileOffset === 0} onClick={() => setFileOffset(n => Math.max(0, n - PAGE_SIZE))}>Previous files</button>
            <span>{fileOffset + 1}–{fileOffset + filePage.rows.length} of {filePage.totalCount} files</span>
            <button disabled={fileOffset + PAGE_SIZE >= filePage.totalCount} onClick={() => setFileOffset(n => n + PAGE_SIZE)}>Next files</button>
          </nav>}
        </>}
    </div>
  </div>;
}
