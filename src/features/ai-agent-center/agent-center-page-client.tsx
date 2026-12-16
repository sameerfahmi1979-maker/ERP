"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useReadCacheOwner, type ReadCacheIdentity } from "@/components/layout/read-cache-boundary";
import { AGENTS, MODULES, agentsInModule, registeredModules, type Agent, type AgentCenterQuery, type AgentCenterSnapshot, type AgentModule, type Outcome } from "@/lib/ai-agent-center/contracts";
import type { AgentCenterMonitor as Monitor, AgentCenterMonitorOutcome } from "@/lib/ai-agent-center/monitor";
import { dubaiTime, getConfirmedHandoff } from "@/lib/ai-agent-center/progress";
import { classifyFeed, readWithinAuthority, reconcileAttention, retainNewest, SAFE_REFRESH_MS, type CaseReadSnapshot } from "@/lib/ai-agent-center/live";
import { readJson, ReadError, retryAuthorizedRead } from "@/lib/reads/client";
import { AgentCenterInspector, type InspectorTab } from "./agent-center-inspector";
import { AgentCenterWorkflow, type AgentState } from "./agent-center-workflow";
import { AgentCenterControls, AgentCenterWorkerControls } from "./agent-center-controls";
import { AgentCenterLiveMonitor, type MonitorLane, type MonitorLaneKey } from "./agent-center-live-monitor";
import { AgentCenterMonitorInspector, isMonitorDuplicateSkip } from "./agent-center-monitor-inspector";
import "./agent-center-monitor-page.css";

const outcomes = [
  { id: "filed", label: "Filed" }, { id: "duplicate", label: "Duplicates skipped" },
  { id: "review", label: "Awaiting review" }, { id: "failed", label: "Failed" },
] as const;

const monitorOutcomes = [
  { id: "discovered", label: "Discovered" }, { id: "uploaded", label: "Uploaded" },
  { id: "aiFilled", label: "AI filled" }, { id: "filed", label: "Filed" },
  { id: "duplicates", label: "Duplicates" }, { id: "held", label: "Held" },
  { id: "renewals", label: "Renewed" }, { id: "failed", label: "Failed" },
] as const;

const monitorWorkers = [
  { key: "intake", stage: "intake", agent: "dms.intake", label: "Intake" },
  { key: "extraction", stage: "ai_fill", agent: "dms.ai-fill", label: "AI Fill" },
  { key: "validation", stage: "review", agent: "dms.review", label: "Review & Approval" },
  { key: "renewal", stage: "lifecycle", agent: "dms.lifecycle", label: "Duplicates & Renewals" },
] as const;

type MonitorHandoff = { caseId: string; eventId: string; from: MonitorLaneKey; to: MonitorLaneKey };
type MonitorCase = ComponentProps<typeof AgentCenterLiveMonitor>["selectedCase"];
type ScopeSelection = number | "company" | null;
type ActivityReadData = AgentCenterSnapshot & { resumeVersion?: number };
type CaseReadData = CaseReadSnapshot & {
  handoff: ReturnType<typeof getConfirmedHandoff>;
  monitor: Pick<Monitor, "selectedCase" | "selectedEvents"> | null;
  monitorHandoff: MonitorHandoff | null;
  motionVersion: number;
};
const NAMESPACE = "ai-agent-center";
const noSubscription = () => () => {};
const dateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dubai", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function CompanyInventory({ inventory }: { inventory: AgentCenterSnapshot["rootInventory"] }) {
  return <section className="ac-view-toolbar" aria-label="Company HR source inventory">
    <strong>HR source inventory</strong>
    <div className="ac-monitor-scope">
      {!inventory ? <span>Inventory unavailable</span> : <>
        {inventory.counts && inventory.observedAt ? <>
          <span>{inventory.counts.folders.toLocaleString("en-US")} folders</span>
          <span>{inventory.counts.files.toLocaleString("en-US")} files in total</span>
          <span>{inventory.counts.reservedFiles.toLocaleString("en-US")} reserved files included</span>
          <span>Last complete scan <time dateTime={inventory.observedAt}>{dateTime.format(new Date(inventory.observedAt))} GST</time></span>
        </> : <span>Awaiting first complete inventory</span>}
        {!inventory.enabled ? <span>Inventory paused</span> : inventory.delayed
          ? <span>Inventory check delayed</span> : inventory.refreshing && <span>Full inventory in progress</span>}
      </>}
    </div>
  </section>;
}

function monitorLane(stage: Monitor["events"][number]["stage"]) {
  return monitorWorkers.find(worker => worker.stage === stage)?.key ?? null;
}

// Acknowledged controls describe scheduling, never the separate service and policy grants.
function reviewFilingNote(runtime: Monitor["runtimes"][number], current: boolean) {
  if (!current || runtime.heartbeatStatus !== "online" || runtime.controlVersion === null ||
    runtime.controlVersion !== runtime.acknowledgedVersion) return "Waiting for current Review telemetry. Filing status is unconfirmed.";
  if (runtime.enabled === false || runtime.paused) return "Review is stopped or paused. New filing cycles cannot start.";
  if (runtime.mode === "observe") return "Observe reports a heartbeat only. Review and automatic filing are inactive.";
  if (runtime.workerGrantsPresent === false) return "Review lacks required permissions. Automatic filing is blocked.";
  if (runtime.windowOpen === false) return "The Review schedule is closed. Automatic filing waits for the next working window.";
  if (runtime.enabled !== true || runtime.paused !== false || runtime.mode !== "recommend") return "Review mode and filing status are unconfirmed.";
  return "Recommend allows document checks. Only scheduled reviews can file verified documents. Filing services and policy authorization are unconfirmed here.";
}

function monitorState(runtime: Monitor["runtimes"][number] | undefined): Omit<MonitorLane, "key"> {
  if (!runtime || runtime.heartbeatStatus === "unbound") return { label: "Telemetry unavailable", status: "unavailable" };
  if (runtime.controlVersion !== null && runtime.controlVersion !== runtime.acknowledgedVersion) {
    const label = runtime.paused ? "Pausing" : runtime.enabled === false ? "Stopping" : "Control acknowledgment pending";
    return { label, status: "degraded" };
  }
  if (runtime.enabled === false) return { label: "Off", status: "off" };
  if (runtime.paused) return { label: "Paused", status: "paused" };
  if (runtime.workerGrantsPresent === false) return { label: "Worker authority missing", status: "degraded" };
  if (runtime.heartbeatStatus === "offline") return { label: "Offline", status: "offline" };
  if (runtime.heartbeatStatus === "stale") return { label: "Stale heartbeat", status: "stale" };
  if (runtime.discoveryActive) return { label: "Scanning SharePoint", status: "running" };
  if (runtime.queue.running > 0) return { label: "Running", status: "running" };
  if (runtime.windowOpen === false) return { label: "Working window closed", status: "scheduled" };
  if (runtime.mode === "observe") return { label: "Heartbeat only", status: "idle" };
  if (runtime.queue.waiting > 0) return { label: "Waiting", status: "waiting" };
  if (runtime.queue.held > 0) return { label: "Attention required", status: "review" };
  if (runtime.schedule?.nextRunAt) return { label: "Scheduled", status: "scheduled" };
  return { label: "Idle", status: "idle" };
}

function aggregateMonitorState(runtimes: Monitor["runtimes"][number][]): Omit<MonitorLane, "key"> {
  const states = runtimes.filter(runtime => runtime.heartbeatStatus !== "unbound").map(monitorState);
  const running = states.filter(state => state.status === "running").length;
  if (running > 0) return { label: `${running} ${running === 1 ? "scope" : "scopes"} running`, status: "running" };
  if (!states.length) return monitorState(undefined);
  return states.every(state => state.label === states[0].label)
    ? states[0]
    : { label: "Mixed worker states", status: "degraded" };
}

function WorkerScopeNavigation({ boundBranches, canChooseBranch, hasCompanyScope, onSelect, onChooseBranch }: {
  boundBranches: AgentCenterSnapshot["choices"][number]["branches"];
  canChooseBranch: boolean;
  hasCompanyScope: boolean;
  onSelect: (scope: ScopeSelection) => void;
  onChooseBranch: () => void;
}) {
  const branch = boundBranches.length === 1 ? boundBranches[0] : null;
  return <>
    {canChooseBranch && (branch
      ? <button type="button" onClick={() => onSelect(branch.id)}>Open controls for {branch.label}</button>
      : <button type="button" onClick={onChooseBranch}>Choose branch for controls</button>)}
    {hasCompanyScope && <button type="button" onClick={() => onSelect("company")}>Open company-only scope</button>}
  </>;
}

function getMonitorHandoff(previous: CaseReadData, current: CaseReadData): MonitorHandoff | null {
  const before = previous.monitor?.selectedEvents.at(-1);
  const after = current.monitor?.selectedEvents.at(-1);
  if (!before || !after || before.caseId !== after.caseId || before.id === after.id || after.kind !== "processing"
    || current.monitor?.selectedCase?.state !== "running" || Date.parse(after.occurredAt) < Date.parse(before.occurredAt)) return null;
  const from = monitorLane(before.stage);
  const to = monitorLane(after.stage);
  return from && to && from !== to ? { caseId: after.caseId, eventId: after.id, from, to } : null;
}

const monitorCaseStatuses = {
  waiting: "queued", running: "running", held: "held", filed: "filed", duplicate: "duplicate",
  renewed: "renewed", failed: "failed", closed: "closed",
} as const;

function deniedRead(error: unknown) {
  return error instanceof ReadError && (error.status === 401 || error.status === 403);
}

function agentStates(snapshot: AgentCenterSnapshot): Partial<Record<Agent["key"], AgentState>> {
  const checkpoint = snapshot.checkpoint;
  return {
    intake: checkpoint ? checkpoint.paused || !checkpoint.policyEnabled
      ? { label: checkpoint.paused ? "Paused" : "Off", status: "paused" }
      : snapshot.laneActivity.intakeRunning ? { label: "Processing a source", status: "running" }
        : { label: "Source check recorded", status: "idle" } : undefined,
    extraction: snapshot.laneActivity.extractionRunning ? { label: "Running AI Fill", status: "running" } : undefined,
    validation: snapshot.laneActivity.reviewWaiting ? { label: "Awaiting approval", status: "review" } : undefined,
  };
}

export function AgentCenterPageClient({ initial, seedOwner, canInspectControls }: {
  initial: AgentCenterSnapshot; seedOwner: ReadCacheIdentity; canInspectControls: boolean;
}) {
  const initialScopeSelection = initial.scope.companyOnly ? "company" : initial.scope.branchId;
  const [companyId, setCompanyId] = useState(initial.scope.companyId);
  const [scopeSelection, setScopeSelection] = useState<ScopeSelection>(initialScopeSelection);
  const companyOnly = scopeSelection === "company";
  const branchId = typeof scopeSelection === "number" ? scopeSelection : null;
  const [module, setModule] = useState<AgentModule>("all");
  const [view, setView] = useState<"monitor" | "map">("monitor");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [monitorOutcome, setMonitorOutcome] = useState<AgentCenterMonitorOutcome | null>(null);
  const [offset, setOffset] = useState(0);
  const [selection, setSelection] = useState<Pick<AgentCenterSnapshot["cases"][number], "id" | "title"> | null>(null);
  const caseId = selection?.id ?? null;
  const [agent, setAgent] = useState<Agent["key"]>("intake");
  const [monitorAgent, setMonitorAgent] = useState<MonitorLaneKey>("intake");
  const [tab, setTab] = useState<InspectorTab>("activity");
  const [now, setNow] = useState(Date.parse(initial.confirmedAt));
  const [foreground, setForeground] = useState(true);
  const [resumeEpoch, setResumeEpoch] = useState(0);
  const resumeVersion = useRef(0);
  const [motionEpoch, setMotionEpoch] = useState(0);
  const motionVersion = useRef(0);
  const branchPicker = useRef<HTMLSelectElement>(null);
  const cache = useReadCacheOwner();
  const queryClient = useQueryClient();
  const queryCache = queryClient.getQueryCache();
  const ownerMatches = cache?.admits(seedOwner) === true;
  const getDenialVersion = () => cache?.readDenialVersion(NAMESPACE) ?? 0;
  const denialVersion = useSyncExternalStore(cache?.subscribe ?? noSubscription, getDenialVersion, getDenialVersion);
  const seedAllowed = ownerMatches && denialVersion === 0;
  const home = companyId === initial.scope.companyId && scopeSelection === initialScopeSelection &&
    !search && !outcome && !monitorOutcome && offset === 0;
  const activityKey = [NAMESPACE, cache?.generation, companyId, scopeSelection, "activity", search, outcome, monitorOutcome, offset] as const;
  const caseKey = [NAMESPACE, cache?.generation, companyId, scopeSelection, "case", caseId] as const;

  function currentRead<T>(key: readonly unknown[]) {
    const entry = queryCache.find<T>({ queryKey: key, exact: true });
    return cache?.readDataIsCurrent(NAMESPACE, entry) ? entry?.state.data : undefined;
  }

  async function readSnapshot(criteria: Omit<AgentCenterQuery, "companyId" | "branchId" | "companyOnly">, signal: AbortSignal) {
    if (!cache) throw new DOMException("Read scope was retired.", "AbortError");
    const result = await readWithinAuthority({
      active: () => cache.admits(seedOwner) && !signal.aborted,
      denialVersion: getDenialVersion,
      revoke: () => cache.denyReadNamespace(NAMESPACE, queryClient.getQueryCache().findAll({ queryKey: [NAMESPACE] })),
    }, () => readJson<{ data: AgentCenterSnapshot }>(NAMESPACE, {
      companyId, branchId, ...(companyOnly ? { companyOnly: true } : {}), ...criteria,
    }, signal), deniedRead);
    if (Boolean(result.data.scope.companyOnly) !== companyOnly) throw new Error("Agent Center scope mismatch.");
    return result.data;
  }

  const refresh = {
    retry: retryAuthorizedRead,
    staleTime: 0,
    refetchInterval: (current: { state: { error: unknown } }) => deniedRead(current.state.error) ? false as const : SAFE_REFRESH_MS,
    refetchIntervalInBackground: false,
    // The restore handler also covers bfcache and fences pre-suspension responses.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  };
  const activityQuery = useQuery<ActivityReadData>({
    ...refresh,
    queryKey: activityKey,
    enabled: ownerMatches,
    initialData: home && seedAllowed ? initial : undefined,
    initialDataUpdatedAt: Date.parse(initial.confirmedAt),
    refetchOnMount: false,
    queryFn: async ({ signal }) => {
      const atRequest = resumeVersion.current;
      const incoming = await readSnapshot({ search, outcome, monitorOutcome, offset }, signal);
      return retainNewest(currentRead<ActivityReadData>(activityKey), { ...incoming, resumeVersion: atRequest });
    },
  });
  const caseQuery = useQuery<CaseReadData>({
    ...refresh,
    queryKey: caseKey,
    enabled: ownerMatches && !!caseId,
    queryFn: async ({ signal }) => {
      const motionAtRequest = motionVersion.current;
      const recovering = queryClient.getQueryState(caseKey)?.status === "error";
      const { selectedCase, attention, scope, confirmedAt, monitor } = await readSnapshot({ caseId }, signal);
      const prior = currentRead<CaseReadData>(caseKey);
      const result: CaseReadData = {
        selectedCase, attention, scope, confirmedAt, handoff: null, monitorHandoff: null,
        monitor: monitor ? { selectedCase: monitor.selectedCase, selectedEvents: monitor.selectedEvents } : null,
        motionVersion: motionAtRequest,
      };
      const newest = retainNewest(prior, result);
      if (newest !== result || !prior || recovering || prior.motionVersion !== motionAtRequest
        || classifyFeed(prior.confirmedAt, Date.parse(newest.confirmedAt), false) !== "live") return newest;
      return {
        ...newest,
        handoff: getConfirmedHandoff(prior.selectedCase, newest.selectedCase),
        monitorHandoff: getMonitorHandoff(prior, newest),
      };
    },
  });
  const denied = deniedRead(activityQuery.error) || deniedRead(caseQuery.error);
  const activityCurrent = cache?.readDataIsCurrent(NAMESPACE, queryCache.find({ queryKey: activityKey, exact: true }));
  const caseCurrent = cache?.readDataIsCurrent(NAMESPACE, queryCache.find({ queryKey: caseKey, exact: true }));
  const snapshot = !denied && ownerMatches && activityCurrent ? activityQuery.data : null;
  const caseData = !denied && ownerMatches && caseCurrent ? caseQuery.data ?? null : null;
  const choices = denied || !ownerMatches ? [] : snapshot?.choices ?? (seedAllowed ? initial.choices : []);
  const monitor = snapshot?.monitor;
  const aggregate = scopeSelection === null;
  const canInspectScopeControls = canInspectControls && (companyOnly
    ? monitor?.canControl === true
    : !aggregate && monitor?.canControl !== false);
  const confirmedAt = view === "monitor" && monitor ? monitor.confirmedAt : snapshot?.confirmedAt;
  const awaitingRefresh = !foreground || (snapshot?.resumeVersion ?? 0) !== resumeEpoch;
  const feed = classifyFeed(confirmedAt ?? null, now, activityQuery.isError || awaitingRefresh);
  const branches = choices.find(choice => choice.id === companyId)?.branches ?? [];
  const companyRuntime = monitor?.scopeRuntimes?.find(scope => scope.branchId === null);
  const canSelectCompanyOnly = companyOnly || !!companyRuntime || snapshot?.canViewCompanyScope === true;
  const canChooseBranch = canInspectControls && branches.length > 0;
  const showScopeNavigation = aggregate && (canChooseBranch || canSelectCompanyOnly);
  const selectedCase = caseData?.selectedCase?.id === caseId ? caseData.selectedCase : null;
  const projectedCase = caseData?.monitor?.selectedCase;
  const monitorCase = projectedCase && (projectedCase.caseId === caseId || projectedCase.legacyCaseId === caseId)
    ? projectedCase : null;
  const caseReference = selectedCase?.dmsNumber ?? monitorCase?.title
    ?? (caseData && !selectedCase ? null : selection?.title ?? null);
  const latestMonitorEvent = caseData?.monitor?.selectedEvents.at(-1);
  const monitorVisualCase: MonitorCase = monitorCase && caseData ? {
    id: monitorCase.caseId, title: caseReference ?? monitorCase.title, stage: monitorLane(monitorCase.stage),
    status: monitorCase.state === "duplicate" && latestMonitorEvent && isMonitorDuplicateSkip(latestMonitorEvent)
      ? "duplicate_skipped" : monitorCaseStatuses[monitorCase.state],
    updatedAt: latestMonitorEvent?.occurredAt ?? caseData.confirmedAt,
  } : selectedCase ? { ...selectedCase, title: caseReference ?? selectedCase.title } : null;
  const activeAgent = selectedCase?.stage ?? agent;
  const lane = AGENTS.find(item => item.key === activeAgent)!;
  const states = snapshot && feed === "live" ? agentStates(snapshot) : {};
  const moduleAgents = agentsInModule(module, AGENTS);
  const runtimeLanes = monitorWorkers.map(worker => {
    const runtime = monitor?.runtimes.find(item => item.stage === worker.stage);
    const scopedRuntimes = (monitor?.scopeRuntimes ?? []).flatMap(scope => {
      const entry = scope.runtimes.find(item => item.stage === worker.stage);
      return entry ? [{ branchId: scope.branchId, runtime: entry }] : [];
    });
    const lane: MonitorLane = {
      key: worker.key,
      ...(monitor && (awaitingRefresh || classifyFeed(monitor.confirmedAt, now, activityQuery.isError) !== "live")
        ? { label: "Last confirmed", status: "stale" as const }
        : aggregate && monitor?.scopeRuntimes
        ? aggregateMonitorState(scopedRuntimes.map(scope => scope.runtime))
        : monitorState(runtime)),
    };
    const boundBranches = branches.filter(branch => scopedRuntimes.some(
      scope => scope.branchId === branch.id && scope.runtime.heartbeatStatus !== "unbound",
    ));
    return { ...worker, runtime, lane, boundBranches };
  });
  const mapRuntime = runtimeLanes.find(worker => worker.key === lane.key);
  const motionAllowed = foreground && feed === "live";
  const caseMotionAllowed = motionAllowed && caseData?.motionVersion === motionEpoch
    && classifyFeed(caseData.confirmedAt, now, caseQuery.isError) === "live";

  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    function resynchronize(event: Event) {
      if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
      const visible = document.visibilityState === "visible" && event.type !== "offline" && navigator.onLine;
      motionVersion.current += 1;
      setMotionEpoch(motionVersion.current);
      setNow(Date.now());
      setForeground(visible);
      if (!visible || !ownerMatches || denied || !cache?.admits(seedOwner)) return;
      setResumeEpoch(++resumeVersion.current);
      void queryClient.refetchQueries({
        type: "active", queryKey: [NAMESPACE, cache.generation, companyId, scopeSelection],
        predicate: query => !deniedRead(query.state.error),
      });
    }
    document.addEventListener("visibilitychange", resynchronize);
    window.addEventListener("online", resynchronize);
    window.addEventListener("offline", resynchronize);
    window.addEventListener("pageshow", resynchronize);
    return () => {
      window.clearInterval(clock);
      document.removeEventListener("visibilitychange", resynchronize);
      window.removeEventListener("online", resynchronize);
      window.removeEventListener("offline", resynchronize);
      window.removeEventListener("pageshow", resynchronize);
    };
  }, [cache, companyId, denied, ownerMatches, queryClient, scopeSelection, seedOwner]);

  function clearScopeSelection() {
    clearCaseSelection();
    setOutcome(null);
    setMonitorOutcome(null);
    setOffset(0);
  }

  function selectScope(value: ScopeSelection) {
    setScopeSelection(value);
    clearScopeSelection();
  }

  function clearCaseSelection() {
    setMotionEpoch(++motionVersion.current);
    setSelection(null);
    setTab("activity");
  }

  function selectCase(item: Pick<AgentCenterSnapshot["cases"][number], "id" | "title">) {
    if (item.id !== caseId) setMotionEpoch(++motionVersion.current);
    setSelection({ id: item.id, title: item.title });
    setTab("case");
  }

  function selectOutcome(value: Outcome | null) {
    setOutcome(value === outcome ? null : value);
    setMonitorOutcome(null);
    setOffset(0);
    setTab("activity");
  }

  function selectMonitorOutcome(value: AgentCenterMonitorOutcome) {
    setMonitorOutcome(value === monitorOutcome ? null : value);
    setOutcome(null);
    setOffset(0);
    setTab("activity");
  }

  function clearList() {
    setSearch("");
    setSearchInput("");
    selectOutcome(null);
  }

  function refreshActivity() {
    void queryClient.invalidateQueries({ queryKey: [NAMESPACE, cache?.generation, companyId] });
  }

  return <div className="agent-center">
    <header className="ac-titlebar">
      <h1>AI Agent Center</h1>
      <div className="ac-scope-controls">
        <span className="ac-live" data-state={feed}>
          {{ live: "Live", loading: "Loading", delayed: "Delayed", stale: "Stale" }[feed]}
        </span>
        {confirmedAt && <span>Updated <time dateTime={confirmedAt}>{dubaiTime(confirmedAt)} GST</time></span>}
        {choices.length > 0 && <>
          <select className="ac-select" aria-label="Company" value={companyId} onChange={event => {
            setCompanyId(Number(event.target.value));
            setScopeSelection(null);
            clearScopeSelection();
          }}>
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select>
          <select ref={branchPicker} className="ac-select" aria-label="Branch" value={scopeSelection ?? ""}
            onChange={event => selectScope(event.target.value === "company" ? "company" : Number(event.target.value) || null)}>
            <option value="">All branches</option>
            {canSelectCompanyOnly && <option value="company">Company only</option>}
            {branches.map(branch => <option key={branch.id} value={branch.id}>{branch.label}</option>)}
          </select>
        </>}
      </div>
    </header>
    <div className="ac-toolbar">
      <div className="ac-tabs" role="group" aria-label="Module">
        {MODULES.map(item => <button key={item.id} type="button" aria-pressed={module === item.id}
          disabled={item.id !== "all" && !registeredModules().includes(item.id)}
          onClick={() => setModule(item.id)}>{item.label}</button>)}
      </div>
      <form className="ac-search" role="search" onSubmit={event => {
        event.preventDefault();
        setSearch(searchInput.trim());
        setOutcome(null);
        setMonitorOutcome(null);
        setOffset(0);
        setTab("activity");
      }}>
        <button type="submit" aria-label="Search for a case"><Search size={17} aria-hidden="true" /></button>
        <input aria-label="Find a case" placeholder="Find a case" maxLength={200} value={searchInput}
          onChange={event => setSearchInput(event.target.value)} />
      </form>
    </div>
    <div className="ac-view-toolbar">
      <div className="ac-tabs" role="group" aria-label="Agent Center view">
        <button type="button" aria-pressed={view === "monitor"} onClick={() => setView("monitor")}>Live Monitor</button>
        <button type="button" aria-pressed={view === "map"} onClick={() => setView("map")}>Workflow Map</button>
      </div>
      {view === "monitor" && snapshot && <div className="ac-monitor-scope">
        {aggregate && <span>All authorized branches · View only</span>}
        {companyOnly && <span>{canInspectScopeControls ? "Company only" : "Company only · View only"}</span>}
        {monitor?.scopeCoverage && <span className="ac-status">
          Heartbeat recorded in {monitor.scopeCoverage.observed} of {monitor.scopeCoverage.scoped} authorized scopes
        </span>}
        {!monitor && <span className="ac-status">Worker telemetry unavailable.</span>}
      </div>}
    </div>
    {companyOnly && snapshot?.scope.companyOnly && view === "monitor" && moduleAgents.length > 0 &&
      <CompanyInventory inventory={snapshot.rootInventory} />}
    {snapshot && moduleAgents.length > 0 ? <>
      {view === "monitor" ? <div className="ac-totals ac-monitor-totals" aria-label="All monitored results in this scope">
        <strong>All time</strong>
        {monitorOutcomes.map(item => <button key={item.id} type="button" data-outcome={item.id} aria-pressed={monitorOutcome === item.id}
          disabled={!monitor} onClick={() => selectMonitorOutcome(item.id)}>
          <strong>{monitor?.counts[item.id] ?? "—"}</strong> {item.label}
        </button>)}
      </div> : <div className="ac-totals" aria-label="Today's results">
        <strong>Today</strong>
        {outcomes.map(item => <button key={item.id} type="button" data-outcome={item.id} aria-pressed={outcome === item.id}
          disabled={snapshot.totals[item.id] === null} onClick={() => selectOutcome(item.id)}>
          <strong>{snapshot.totals[item.id] ?? "—"}</strong> {item.label}
        </button>)}
      </div>}
      <div className="ac-grid ac-view-grid" data-view={view}>
        <div className="ac-workflow-column" hidden={view !== "map"}>
          <AgentCenterWorkflow states={states} selectedAgent={activeAgent} measurement={snapshot.intakeProgress}
            selectedCase={selectedCase ? { ...selectedCase, title: caseReference ?? "Selected case" } : null}
            handoff={view === "map" && caseMotionAllowed ? caseData?.handoff ?? null : null} onSelect={key => {
              setAgent(key);
              if (key !== selectedCase?.stage) clearCaseSelection();
            }} onSelectCase={() => setTab("case")} />
          <AgentCenterControls key={`${companyId}:${scopeSelection}:${lane.id}`} lane={lane} companyId={companyId}
            branchId={branchId} companyOnly={companyOnly} scopeLabel={`${snapshot.scope.company} · ${snapshot.scope.branch}`}
            runtimeLabel={(mapRuntime?.runtime ? mapRuntime.lane.label : states[lane.key]?.label) ?? "Status unavailable"}
            canInspect={canInspectScopeControls && view === "map"} projectedState={aggregate ? undefined : mapRuntime?.runtime}
            scopeNavigation={showScopeNavigation && <WorkerScopeNavigation boundBranches={mapRuntime?.boundBranches ?? []}
              canChooseBranch={canChooseBranch} hasCompanyScope={canSelectCompanyOnly}
              onSelect={selectScope} onChooseBranch={() => branchPicker.current?.focus()} />}
            projectionConfirmedAt={monitor?.confirmedAt}
            onControlChanged={refreshActivity} />
        </div>
        <section className="ac-monitor-rail" aria-label="DMS agents" hidden={view !== "monitor"}>
          <h2>DMS agents</h2>
          {runtimeLanes.map(({ agent: workerId, key, label, runtime, lane: laneState, boundBranches }) => <AgentCenterWorkerControls
            key={`${companyId}:${scopeSelection}:${workerId}`} agent={workerId} label={label} companyId={companyId}
            branchId={branchId} companyOnly={companyOnly} scopeLabel={`${snapshot.scope.company} · ${snapshot.scope.branch}`}
            runtimeLabel={laneState.label} canInspect={canInspectScopeControls && view === "monitor"}
            selected={monitorAgent === key} onSelect={() => setMonitorAgent(key)} projectedState={aggregate ? undefined : runtime}
            projectionConfirmedAt={monitor?.confirmedAt}
            onControlChanged={refreshActivity}
            scopeNavigation={showScopeNavigation && <WorkerScopeNavigation boundBranches={boundBranches}
              canChooseBranch={canChooseBranch} hasCompanyScope={canSelectCompanyOnly}
              onSelect={selectScope} onChooseBranch={() => branchPicker.current?.focus()} />}>
            {runtime && <dl className="ac-runtime-metrics">
              {!aggregate && <>
                <div><dt>Heartbeat</dt><dd>{runtime.heartbeatAt
                  ? <>{runtime.heartbeatStatus === "offline" ? "Offline · " : runtime.heartbeatStatus === "stale" ? "Stale · " : null}
                    <time dateTime={runtime.heartbeatAt}>{dateTime.format(new Date(runtime.heartbeatAt))} GST</time></>
                  : runtime.heartbeatStatus === "offline" ? "Offline" : "Unavailable"}</dd></div>
                <div><dt>Last cycle</dt><dd>{runtime.lastRunAt
                  ? <><time dateTime={runtime.lastRunAt}>{dateTime.format(new Date(runtime.lastRunAt))} GST</time>
                    {runtime.lastRunStatus === "completed" ? " · Completed" : runtime.lastRunStatus === "failed" ? " · Failed" : ""}</>
                  : "Unavailable"}</dd></div>
                {runtime.stage === "intake" && <div><dt>Last successful scan</dt><dd>{runtime.lastScanAt
                  ? <time dateTime={runtime.lastScanAt}>{dateTime.format(new Date(runtime.lastScanAt))} GST</time>
                  : runtime.lastScanAt === null ? "None recorded" : "Unavailable"}</dd></div>}
                <div><dt>Last completed job</dt><dd>{runtime.lastWorkAt
                  ? <time dateTime={runtime.lastWorkAt}>{dateTime.format(new Date(runtime.lastWorkAt))} GST</time>
                  : runtime.lastWorkAt === null ? "None visible" : "Unavailable"}</dd></div>
                <div><dt>Next run</dt><dd>{runtime.schedule?.nextRunAt
                  ? <time dateTime={runtime.schedule.nextRunAt}>{dateTime.format(new Date(runtime.schedule.nextRunAt))} GST</time>
                  : runtime.schedule ? "No run scheduled" : "Unavailable"}</dd></div>
              </>}
              <div className="ac-queue-stat"><dt>Waiting</dt><dd>{runtime.queue.waiting}</dd></div>
              <div className="ac-queue-stat"><dt>In flight</dt><dd>{runtime.queue.running}</dd></div>
              {runtime.queue.held > 0 && <div className="ac-queue-stat"><dt>Held</dt><dd>{runtime.queue.held}</dd></div>}
              {runtime.queue.retryScheduled > 0 && <div className="ac-queue-stat"><dt>Retries scheduled</dt><dd>{runtime.queue.retryScheduled}</dd></div>}
            </dl>}
            {monitorAgent === key && runtime?.stage === "review" && !aggregate &&
              <p className="text-sm text-muted-foreground" role="note" aria-label="Automatic filing conditions">
                {reviewFilingNote(runtime, motionAllowed)}
              </p>}
          </AgentCenterWorkerControls>)}
        </section>
        <div className="ac-monitor-network" hidden={view !== "monitor"}>
          <AgentCenterLiveMonitor lanes={runtimeLanes.map(item => item.lane)} selectedAgent={monitorAgent}
            monitor={monitor} aggregate={aggregate}
            selectedCase={monitorVisualCase} measurement={aggregate ? null : snapshot.intakeProgress}
            scopeCounts={aggregate ? undefined : monitor?.counts} onSelectLane={setMonitorAgent}
            handoff={view === "monitor" && !aggregate && caseMotionAllowed ? caseData?.monitorHandoff ?? null : null}
            isLive={view === "monitor" && !!monitor && motionAllowed} onSelectCase={() => setTab("case")} />
        </div>
        {(view === "monitor" && monitor) || (tab === "case" && monitorCase && !selectedCase) ?
          <AgentCenterMonitorInspector monitor={monitor} selectedCase={monitorCase ?? selectedCase ?? null}
            selectedEvents={caseData?.monitor?.selectedEvents ?? []} caseReference={caseReference} tab={tab} onTab={setTab}
            caseLoading={!!caseId && caseQuery.isPending} onRetryCase={caseQuery.isError ? () => void caseQuery.refetch() : undefined}
            listLabel={monitorOutcomes.find(item => item.id === monitorOutcome)?.label ?? (search ? "Search results" : "Recent activity")}
            onSelect={selectCase} filtered={!!search || !!monitorOutcome} offset={offset} onClearList={clearList}
            onPrevious={() => setOffset(value => Math.max(0, value - 50))}
            onMore={() => setOffset(value => Math.min(5000, value + 50))} /> :
          <AgentCenterInspector snapshot={{ ...snapshot, selectedCase: selectedCase ?? null,
            attention: reconcileAttention(snapshot, selectedCase ? caseData : null, !!search) }}
            caseReference={caseReference} tab={tab} onTab={setTab}
            caseLoading={!!caseId && caseQuery.isPending}
            onRetryCase={caseQuery.isError ? () => void caseQuery.refetch() : undefined}
            listLabel={outcomes.find(item => item.id === outcome)?.label ?? (search ? "Search results" : "Recent cases")}
            onSelect={selectCase} filtered={!!search || !!outcome} offset={offset} onClearList={clearList}
            onPrevious={() => setOffset(value => Math.max(0, value - 50))}
            onMore={() => setOffset(value => Math.min(5000, value + 50))} />}
      </div>
    </> : <section className="ac-status" aria-live="polite">
      <p>{denied || !ownerMatches ? "Your access to this scope could not be verified." : activityQuery.isError
        ? "Agent Center records are unavailable." : "Loading authorized activity…"}</p>
      {denied || !ownerMatches ? <button type="button" onClick={() => window.location.reload()}>Reload authorized scopes</button>
        : activityQuery.isError && <button type="button" onClick={() => void activityQuery.refetch()}>Retry</button>}
    </section>}
  </div>;
}
