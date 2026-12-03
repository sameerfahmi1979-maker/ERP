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
import { AgentCenterMonitorInspector } from "./agent-center-monitor-inspector";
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

function monitorLane(stage: Monitor["events"][number]["stage"]) {
  return monitorWorkers.find(worker => worker.stage === stage)?.key ?? null;
}

function monitorState(runtime: Monitor["runtimes"][number] | undefined): Omit<MonitorLane, "key"> {
  if (!runtime || runtime.heartbeatStatus === "unbound") return { label: "Telemetry unavailable", status: "unavailable" };
  if (runtime.controlVersion !== null && runtime.controlVersion !== runtime.acknowledgedVersion) {
    const label = runtime.paused ? "Pausing" : runtime.enabled === false ? "Stopping" : "Control acknowledgment pending";
    return { label, status: "degraded" };
  }
  if (runtime.enabled === false) return { label: "Off", status: "off" };
  if (runtime.paused) return { label: "Paused", status: "paused" };
  if (runtime.heartbeatStatus === "offline") return { label: "Offline", status: "offline" };
  if (runtime.heartbeatStatus === "stale") return { label: "Stale heartbeat", status: "stale" };
  if (runtime.queue.running > 0) return { label: "Running", status: "running" };
  if (runtime.queue.waiting > 0) return { label: "Waiting", status: "waiting" };
  if (runtime.queue.held > 0) return { label: "Attention required", status: "review" };
  if (runtime.schedule?.nextRunAt) return { label: "Scheduled", status: "scheduled" };
  return { label: "Idle", status: "idle" };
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
  waiting: "queued", running: "running", held: "review", filed: "filed", duplicate: "duplicate",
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
  const [companyId, setCompanyId] = useState(initial.scope.companyId);
  const [branchId, setBranchId] = useState<number | null>(initial.scope.branchId);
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
  const [motionEpoch, setMotionEpoch] = useState(0);
  const motionVersion = useRef(0);
  const cache = useReadCacheOwner();
  const queryClient = useQueryClient();
  const queryCache = queryClient.getQueryCache();
  const ownerMatches = cache?.admits(seedOwner) === true;
  const getDenialVersion = () => cache?.readDenialVersion(NAMESPACE) ?? 0;
  const denialVersion = useSyncExternalStore(cache?.subscribe ?? noSubscription, getDenialVersion, getDenialVersion);
  const seedAllowed = ownerMatches && denialVersion === 0;
  const home = companyId === initial.scope.companyId && branchId === initial.scope.branchId &&
    !search && !outcome && !monitorOutcome && offset === 0;
  const activityKey = [NAMESPACE, cache?.generation, companyId, branchId, "activity", search, outcome, monitorOutcome, offset] as const;
  const caseKey = [NAMESPACE, cache?.generation, companyId, branchId, "case", caseId] as const;

  function currentRead<T>(key: readonly unknown[]) {
    const entry = queryCache.find<T>({ queryKey: key, exact: true });
    return cache?.readDataIsCurrent(NAMESPACE, entry) ? entry?.state.data : undefined;
  }

  async function readSnapshot(criteria: Omit<AgentCenterQuery, "companyId" | "branchId">, signal: AbortSignal) {
    if (!cache) throw new DOMException("Read scope was retired.", "AbortError");
    const result = await readWithinAuthority({
      active: () => cache.admits(seedOwner) && !signal.aborted,
      denialVersion: getDenialVersion,
      revoke: () => cache.denyReadNamespace(NAMESPACE, queryClient.getQueryCache().findAll({ queryKey: [NAMESPACE] })),
    }, () => readJson<{ data: AgentCenterSnapshot }>(NAMESPACE, { companyId, branchId, ...criteria }, signal), deniedRead);
    return result.data;
  }

  const refresh = {
    retry: retryAuthorizedRead,
    staleTime: 0,
    refetchInterval: (current: { state: { error: unknown } }) => deniedRead(current.state.error) ? false as const : SAFE_REFRESH_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always" as const,
    refetchOnReconnect: "always" as const,
  };
  const activityQuery = useQuery<AgentCenterSnapshot>({
    ...refresh,
    queryKey: activityKey,
    enabled: ownerMatches,
    initialData: home && seedAllowed ? initial : undefined,
    initialDataUpdatedAt: Date.parse(initial.confirmedAt),
    refetchOnMount: false,
    queryFn: async ({ signal }) => {
      const incoming = await readSnapshot({ search, outcome, monitorOutcome, offset }, signal);
      return retainNewest(currentRead<AgentCenterSnapshot>(activityKey), incoming);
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
  const canInspectScopeControls = canInspectControls && monitor?.canControl !== false;
  const confirmedAt = view === "monitor" && monitor ? monitor.confirmedAt : snapshot?.confirmedAt;
  const feed = classifyFeed(confirmedAt ?? null, now, activityQuery.isError);
  const branches = choices.find(choice => choice.id === companyId)?.branches ?? [];
  const selectedCase = caseData?.selectedCase?.id === caseId ? caseData.selectedCase : null;
  const projectedCase = caseData?.monitor?.selectedCase;
  const monitorCase = projectedCase && (projectedCase.caseId === caseId || projectedCase.legacyCaseId === caseId)
    ? projectedCase : null;
  const caseReference = selectedCase?.dmsNumber ?? monitorCase?.title
    ?? (caseData && !selectedCase ? null : selection?.title ?? null);
  const monitorVisualCase: MonitorCase = monitorCase && caseData ? {
    id: monitorCase.caseId, title: caseReference ?? monitorCase.title, stage: monitorLane(monitorCase.stage),
    status: monitorCaseStatuses[monitorCase.state], updatedAt: caseData.monitor?.selectedEvents.at(-1)?.occurredAt ?? caseData.confirmedAt,
  } : selectedCase ? { ...selectedCase, title: caseReference ?? selectedCase.title } : null;
  const activeAgent = selectedCase?.stage ?? agent;
  const lane = AGENTS.find(item => item.key === activeAgent)!;
  const states = snapshot ? agentStates(snapshot) : {};
  const moduleAgents = agentsInModule(module, AGENTS);
  const runtimeLanes = monitorWorkers.map(worker => {
    const runtime = monitor?.runtimes.find(item => item.stage === worker.stage);
    const lane: MonitorLane = { key: worker.key, ...monitorState(runtime) };
    return { ...worker, runtime, lane };
  });
  const mapRuntime = runtimeLanes.find(worker => worker.key === lane.key);
  const motionAllowed = foreground && feed === "live";
  const caseMotionAllowed = motionAllowed && caseData?.motionVersion === motionEpoch
    && classifyFeed(caseData.confirmedAt, now, caseQuery.isError) === "live";

  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    function resynchronize() {
      motionVersion.current += 1;
      setMotionEpoch(motionVersion.current);
      setNow(Date.now());
      setForeground(document.visibilityState === "visible");
    }
    document.addEventListener("visibilitychange", resynchronize);
    window.addEventListener("online", resynchronize);
    return () => {
      window.clearInterval(clock);
      document.removeEventListener("visibilitychange", resynchronize);
      window.removeEventListener("online", resynchronize);
    };
  }, []);

  function clearScopeSelection() {
    clearCaseSelection();
    setOutcome(null);
    setMonitorOutcome(null);
    setOffset(0);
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
    void queryClient.invalidateQueries({ queryKey: [NAMESPACE, cache?.generation, companyId, branchId] });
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
            setBranchId(null);
            clearScopeSelection();
          }}>
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select>
          <select className="ac-select" aria-label="Branch" value={branchId ?? ""} onChange={event => {
            setBranchId(event.target.value ? Number(event.target.value) : null);
            clearScopeSelection();
          }}>
            <option value="">All branches</option>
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
      {view === "monitor" && snapshot && !monitor && <span className="ac-status">
        {branchId === null ? "Select a branch for worker telemetry." : "Worker telemetry unavailable."}
      </span>}
    </div>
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
          <AgentCenterControls key={`${companyId}:${branchId}:${lane.id}`} lane={lane} companyId={companyId}
            branchId={branchId} scopeLabel={`${snapshot.scope.company} · ${snapshot.scope.branch}`}
            runtimeLabel={(mapRuntime?.runtime ? mapRuntime.lane.label : states[lane.key]?.label) ?? "Status unavailable"}
            canInspect={canInspectScopeControls && view === "map"} projectedState={mapRuntime?.runtime}
            projectionConfirmedAt={monitor?.confirmedAt}
            onControlChanged={refreshActivity} />
        </div>
        <section className="ac-monitor-rail" aria-label="DMS agents" hidden={view !== "monitor"}>
          <h2>DMS agents</h2>
          {runtimeLanes.map(({ agent: workerId, key, label, runtime, lane: laneState }) => <AgentCenterWorkerControls
            key={`${companyId}:${branchId}:${workerId}`} agent={workerId} label={label} companyId={companyId}
            branchId={branchId} scopeLabel={`${snapshot.scope.company} · ${snapshot.scope.branch}`}
            runtimeLabel={laneState.label} canInspect={canInspectScopeControls && view === "monitor"}
            selected={monitorAgent === key} onSelect={() => setMonitorAgent(key)} projectedState={runtime}
            projectionConfirmedAt={monitor?.confirmedAt}
            onControlChanged={refreshActivity}>
            {runtime && <dl className="ac-runtime-metrics">
              <div><dt>Heartbeat</dt><dd>{runtime.heartbeatAt
                ? <>{runtime.heartbeatStatus === "offline" ? "Offline · " : runtime.heartbeatStatus === "stale" ? "Stale · " : null}
                  <time dateTime={runtime.heartbeatAt}>{dateTime.format(new Date(runtime.heartbeatAt))} GST</time></>
                : runtime.heartbeatStatus === "offline" ? "Offline" : "Unavailable"}</dd></div>
              <div><dt>Next run</dt><dd>{runtime.schedule?.nextRunAt
                ? <time dateTime={runtime.schedule.nextRunAt}>{dateTime.format(new Date(runtime.schedule.nextRunAt))} GST</time>
                : runtime.schedule ? "No run scheduled" : "Unavailable"}</dd></div>
              <div><dt>Waiting</dt><dd>{runtime.queue.waiting}</dd></div>
              <div><dt>In flight</dt><dd>{runtime.queue.running}</dd></div>
              {runtime.queue.held > 0 && <div><dt>Held</dt><dd>{runtime.queue.held}</dd></div>}
              {runtime.queue.retryScheduled > 0 && <div><dt>Retries scheduled</dt><dd>{runtime.queue.retryScheduled}</dd></div>}
            </dl>}
          </AgentCenterWorkerControls>)}
        </section>
        <div className="ac-monitor-network" hidden={view !== "monitor"}>
          <AgentCenterLiveMonitor lanes={runtimeLanes.map(item => item.lane)} selectedAgent={monitorAgent}
            selectedCase={monitorVisualCase} measurement={snapshot.intakeProgress} onSelectLane={setMonitorAgent}
            handoff={view === "monitor" && caseMotionAllowed ? caseData?.monitorHandoff ?? null : null}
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
