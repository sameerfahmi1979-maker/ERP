"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { ERPCombobox, type ERPComboboxProps } from "@/components/erp/combobox";
import { ERPChildDialogForm } from "@/components/erp/erp-child-dialog-form";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  validateApprovalPolicyVersion, validateApprovalPublication,
  type ApprovalPolicyVersion as Policy, type ApprovalStep,
} from "@/lib/global-approvals/policy";
import { saveGlobalApprovalPolicy } from "@/server/actions/global-approvals/policies";
import { approvalModeChoices } from "@/lib/global-approvals/registry";

type Option = { id: number; name: string };
type Props = {
  policies: Policy[];
  roleOptions: (Option & { companyId: number | null; scope: string; moduleCode: string | null })[];
  companyOptions: Option[];
  branchOptions: (Option & { companyId: number })[];
  policyOwners: Record<string, string>;
  canManage: boolean;
  actionOptions: string[];
  ownDraftKeys: string[];
};
type Intent = "save" | "publish" | "revoke" | "view";
type Selection = { intent: Intent; initial: Policy; source?: Policy };

const modes = {
  single: "Single approval", multiple: "Multiple approvals",
  automatic: "Automatic", exception_only: "Exception only",
} satisfies Record<Policy["mode"], string>;
const riskOptions = ["low", "medium", "high", "critical"].map(value => ({ value, label: value }));
const roleRules = [{ value: "one", label: "One assignee" }, { value: "all", label: "All assignees" }];
const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";
const option = (item: Option) => ({ value: item.id, label: item.name });
const identity = (p: Policy) => p.policyId + ":" + p.version;
const formatDate = (time: string) => new Date(time).toISOString().replace("T", " ").replace(/(\.000)?Z$/, " UTC");
const newStep = (): ApprovalStep => ({ roleId: 0, rule: "one" });
const eligibleRoles = (options: Props, p: Policy) =>
  options.roleOptions.filter(role => p.companyId !== null && role.companyId === p.companyId &&
    (role.scope === "company" || (role.scope === "branch" && p.branchId !== null) ||
      (role.scope === "module" && !!p.module && role.moduleCode === p.module)));

function draft(source?: Policy): Policy {
  const effectiveFrom = new Date().toISOString().slice(0, 16) + ":00Z";
  if (source) return { ...source, version: source.version + 1, status: "draft" };
  return {
    policyId: crypto.randomUUID(), version: 1, status: "draft",
    companyId: null, branchId: null, inheritGlobal: false,
    module: null, action: null, subtype: null,
    mode: "single", steps: [newStep()], conditions: {},
    effectiveFrom, effectiveUntil: null,
  };
}

function Choice({ label, ...props }: ERPComboboxProps & { label: string }) {
  return <div className="min-w-0 space-y-1">
    <span className="font-medium">{label}{props.required && <span className="text-destructive"> *</span>}</span>
    <ERPCombobox name={label} ariaLabel={label} triggerClassName="h-8" allowClear={!props.required}
      maxVisibleOptions={80} {...props} />
  </div>;
}

function Stages({ title, steps, roles, single, onChange }: {
  title: string; steps: ApprovalStep[]; roles: Option[]; single?: boolean;
  onChange: (steps: ApprovalStep[]) => void;
}) {
  return <fieldset className="min-w-0 space-y-2">
    <legend className="font-semibold">{title}</legend>
    {steps.map((step, index) => {
      const label = title + " " + (index + 1);
      const update = (next: ApprovalStep) => onChange(steps.map((item, i) => i === index ? next : item));
      return <div key={index} className="grid min-w-0 items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <Choice label={label + " role"} value={step.roleId || null} options={roles.map(option)} required
          onValueChange={id => update({ ...step, roleId: Number(id) })} />
        {!single && <>
          <Choice label={label + " rule"} value={step.rule} options={roleRules} required
            onValueChange={rule => update({ ...step, rule: rule === "all" ? "all" : "one" })} />
          <div className="flex gap-1">
            <Button type="button" size="sm" variant="outline" disabled={!index} aria-label={"Move up " + label}
              onClick={() => {
                const next = [...steps];
                [next[index - 1], next[index]] = [step, next[index - 1]];
                onChange(next);
              }}>Move up</Button>
            <Button type="button" size="sm" variant="outline" aria-label={"Remove " + label}
              onClick={() => onChange(steps.filter((_, i) => i !== index))}>Remove</Button>
          </div>
        </>}
      </div>;
    })}
    {(!single || !steps.length) && <Button type="button" variant="outline" size="sm" disabled={steps.length >= 32}
      onClick={() => onChange([...steps, newStep()])}>Add {title.toLowerCase()}</Button>}
  </fieldset>;
}

const textConditions = {
  documentFamily: "Document family", requesterRelationship: "Requester relationship",
  revision: "Required revision", currency: "Currency code",
} as const;
const numberConditions = {
  minAmountMinor: "Minimum amount in minor units", maxAmountMinor: "Maximum amount in minor units",
  minEvidenceQuality: "Minimum evidence quality (0â€“100)",
} as const;

function executionNote(p: Policy): string {
  switch (p.action) {
    case "hr.wps.release":
    case "hr.settlement.release":
      return "Treasury uses this route in enabled scopes. A separate handoff records the payment outcome.";
    case "reports.email.send":
      return "Report delivery checks this route for a verified attachment and exact recipient in one company.";
    case "admin.access.grant":
      return "The scoped grant workflow checks this policy. Global access retains its own independent review.";
    case "supply.purchase.commit":
      return "Matching purchase lines will be held. The quantity workflow cannot verify priced commitments.";
    case "dms.document.file":
      if (p.mode === "automatic" || p.mode === "exception_only") {
        return "Use the document type code as Subtype and the AI Fill profile hash as Required revision. A matching worker mandate, independent Quality decision and duplicate clearance are still required.";
      }
      return "Officer filing stays in the DMS approval workflow. This rule cannot enable unattended filing.";
    default:
      return "The existing module controls this action. You can simulate the proposed route here. Publishing does not switch the module to the new route.";
  }
}

function Fields({ value: p, set, options }: { value: Policy; set: (value: Policy) => void; options: Props }) {
  const fixedTarget = p.version > 1;
  const roles = eligibleRoles(options, p);
  const patch = (change: Partial<Policy>) => set({ ...p, ...change });
  const modeChoices = approvalModeChoices(p.action);
  const changeTarget = (module: string | null, action: string | null) => {
    const reset = !approvalModeChoices(action).includes(p.mode);
    patch({ module, action, subtype: null, ...(reset ? { mode: "single" as const, steps: [newStep()] } : {}) });
  };
  const condition = (key: string, value: string | number | null) => {
    const next = { ...p.conditions };
    if (value === "" || value === null) Reflect.deleteProperty(next, key);
    else Object.assign(next, { [key]: value });
    patch({ conditions: next });
  };
  const dateField = (key: "effectiveFrom" | "effectiveUntil", label: string) => {
    const date = p[key];
    return <label className="block min-w-0 space-y-1">{label}
      <Input type="datetime-local" step="any" required={key === "effectiveFrom"}
        value={date ? new Date(date).toISOString().slice(0, -1) : ""}
        onChange={e => patch({ [key]: e.target.value ? e.target.value + "Z" : key === "effectiveFrom" ? "" : null })} />
    </label>;
  };
  return <>
    <fieldset className="min-w-0 space-y-3">
      <legend className="font-semibold">Scope and effective dates</legend>
      <div className={grid}>
        <Choice label="Company" disabled={fixedTarget} value={p.companyId} options={options.companyOptions.map(option)}
          placeholder="Global System" onValueChange={id => {
            const companyId = id === null ? null : Number(id);
            const retain = (step: ApprovalStep) => ({ ...step, roleId: 0 });
            patch({ companyId, branchId: null, inheritGlobal: false, steps: p.steps.map(retain),
              ...(p.fallback ? { fallback: p.fallback.map(retain) } : {}) });
          }} />
        <Choice label="Branch" value={p.branchId} disabled={fixedTarget || p.companyId === null}
          options={options.branchOptions.filter(b => b.companyId === p.companyId).map(option)}
          placeholder={p.companyId === null ? "Global scope" : "All company branches"}
          onValueChange={id => patch({ branchId: id === null ? null : Number(id) })} />
        {p.companyId === null && <label className="flex items-center gap-2">
          <Checkbox checked={p.inheritGlobal} onCheckedChange={checked => patch({ inheritGlobal: checked })} />
          Allow companies to inherit this global policy
        </label>}
      </div>
      <div className={grid}>
        <Choice label="Module" value={p.module} disabled={fixedTarget} placeholder="All modules"
          options={[...new Set(options.actionOptions.map(code => code.split(".")[0]))].map(value => ({ value, label: value }))}
          onValueChange={module => changeTarget(module ? String(module) : null, null)} />
        <Choice label="Action" disabled={fixedTarget} value={p.action} placeholder="Default for scope"
          options={options.actionOptions.filter(code => !p.module || code.startsWith(p.module + "."))
            .map(value => ({ value, label: value }))}
          onValueChange={action => changeTarget(action ? String(action).split(".")[0] : p.module,
            action ? String(action) : null)} />
        <label>Subtype<Input value={p.subtype ?? ""} disabled={fixedTarget || !p.action}
          onChange={e => patch({ subtype: e.target.value || null })} /></label>
        {dateField("effectiveFrom", "Effective from (UTC) *")}
        {dateField("effectiveUntil", "Effective until (UTC)")}
      </div>
    </fieldset>
    <fieldset className="min-w-0 space-y-2">
      <legend className="font-semibold">Conditions</legend>
      <p className="text-xs text-muted-foreground">Every specified condition must match. Blank fields leave that fact unrestricted.</p>
      <div className={grid}>
        <Choice label="Risk" value={p.conditions.risk ?? null} options={riskOptions} placeholder="Any risk"
          onValueChange={value => condition("risk", value)} />
        {Object.entries(textConditions).map(([key, label]) => <label key={key}>{label}
          <Input value={p.conditions[key as keyof typeof textConditions] ?? ""}
            onChange={e => condition(key, key === "currency" ? e.target.value.toUpperCase() : e.target.value)} />
        </label>)}
        {Object.entries(numberConditions).map(([key, label]) => <label key={key}>{label}
          <Input type="number" min={0} max={key === "minEvidenceQuality" ? 100 : undefined} step={key === "minEvidenceQuality" ? "any" : 1}
            value={p.conditions[key as keyof typeof numberConditions] ?? ""}
            onChange={e => condition(key, e.target.value === "" ? null : e.target.valueAsNumber)} />
        </label>)}
      </div>
    </fieldset>
    <Choice label="Approval mode" value={p.mode} required
      options={modeChoices.map(value => ({ value, label: modes[value] }))}
      onValueChange={value => {
        const mode = value as Policy["mode"];
        if (mode === p.mode || !modeChoices.includes(mode)) return;
        const steps = mode === "single" ? [newStep()] : mode === "multiple" ? [newStep(), newStep()] : [];
        patch({ mode, steps, ...(mode === "exception_only" && !p.fallback?.length ? { fallback: [newStep()] } : {}) });
      }} />
    <p className="text-xs text-muted-foreground">{executionNote(p)}</p>
    {(p.mode === "single" || p.mode === "multiple") &&
      <Stages title="Approval stage" steps={p.steps} roles={roles} single={p.mode === "single"}
        onChange={steps => patch({ steps })} />}
    <Stages title="Exception stage" steps={p.fallback ?? []} roles={roles}
      onChange={fallback => {
        const next = { ...p, fallback };
        if (!fallback.length) Reflect.deleteProperty(next, "fallback");
        set(next);
      }} />
    {p.mode === "exception_only" && <p>Eligible records complete automatically. At least one exception stage is required.</p>}
  </>;
}

function company(p: Policy, options: Props) {
  return p.companyId === null ? "Global System" :
    options.companyOptions.find(c => c.id === p.companyId)?.name ?? "Unavailable company";
}

function branch(p: Policy, options: Props) {
  return p.branchId === null ? (p.companyId === null ? "Global" : "All branches") :
    options.branchOptions.find(b => b.companyId === p.companyId && b.id === p.branchId)?.name ?? "Unavailable branch";
}

function Review({ p, options }: { p: Policy; options: Props }) {
  const roles = eligibleRoles(options, p);
  const stageName = (s: ApprovalStep) =>
    (roles.find(role => role.id === s.roleId)?.name ?? "Unavailable role") +
    (s.rule === "all" ? " (all assignees)" : " (one assignee)");
  const conditionLabels: Record<string, string> = { ...textConditions, ...numberConditions, risk: "Risk" };
  const facts = [
    ["Owner", options.policyOwners[identity(p)] ?? "Unavailable"],
    ["Scope", [company(p, options), branch(p, options), p.inheritGlobal ? "Inherited by companies" : null].filter(Boolean).join(" Â· ")],
    ["Target", [p.module ?? "All modules", p.action ?? "Default", p.subtype].filter(Boolean).join(" Â· ")],
    ["Effective from", formatDate(p.effectiveFrom)],
    ["Effective until", p.effectiveUntil ? formatDate(p.effectiveUntil) : "No expiry"],
    ["Mode", modes[p.mode]],
    ["Effect on workflow", executionNote(p)],
    ["Approval stages", p.steps.map(stageName).join(" â†’ ") || "No human stages"],
    ["Exception stages", p.fallback?.map(stageName).join(" â†’ ") || "Hold for review"],
    ["Conditions", Object.entries(p.conditions).map(([key, value]) => conditionLabels[key] + " = " + value).join(" Â· ") || "No additional conditions"],
  ];
  return <dl className="grid gap-2 break-words sm:grid-cols-[10rem_minmax(0,1fr)]">
    {facts.map(([field, value]) => <div className="contents" key={field}>
      <dt className="font-medium">{field}</dt><dd className="break-all">{value}</dd>
    </div>)}
  </dl>;
}

function problems(p: Policy, intent: Intent, options: Props) {
  if (intent === "revoke" || intent === "view") return [];
  const errors = intent === "publish"
    ? validateApprovalPublication({ ...p, status: "published" }, options.policies)
    : validateApprovalPolicyVersion(p);
  if (p.companyId !== null && !options.companyOptions.some(c => c.id === p.companyId)) {
    errors.push("Choose an available company.");
  }
  if (p.branchId !== null && !options.branchOptions.some(b => b.id === p.branchId && b.companyId === p.companyId)) {
    errors.push("Choose a branch belonging to the selected company.");
  }
  if ((p.action && !options.actionOptions.includes(p.action)) ||
      (p.module && !options.actionOptions.some(action => action.startsWith(p.module + ".")))) {
    errors.push("Choose a registered module and action.");
  }
  const roles = eligibleRoles(options, p);
  if ([...p.steps, ...(p.fallback ?? [])].some(s => !roles.some(role => role.id === s.roleId))) {
    errors.push("Choose an available approval role for every stage.");
  }
  return errors;
}

const submitLabels = { save: "Save draft", publish: "Publish policy", revoke: "Revoke policy", view: "Policy details" };
const completed = { save: "Draft saved", publish: "Policy published", revoke: "Policy revoked" };

function PolicyDialog({ selection, options, close, onSuccess }: {
  selection: Selection; options: Props; close: () => void; onSuccess: (message: string) => void;
}) {
  const { intent, initial } = selection;
  const [value, setValue] = useState(initial);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const router = useRouter();
  const issues = problems(value, intent, options);
  const saving = intent === "save";
  const viewing = intent === "view";
  const submit = async () => {
    if (!options.canManage || intent === "view" || issues.length || uncertain) return;
    if (!reason.trim()) { setError("Enter a reason for this change."); return; }
    if (intent === "publish") {
      const errors = validateApprovalPublication({ ...initial, status: "published" }, options.policies, new Date().toISOString());
      if (errors.length) { setError(errors.join(". ")); return; }
    }
    setError("");
    try {
      // For decisions, submit precisely the stored version the reviewer saw.
      const previous = saving && selection.source?.status !== "draft" ? null : initial;
      const result = await saveGlobalApprovalPolicy(saving ? value : initial, intent, reason.trim(), previous);
      if (!result.ok) {
        setError(result.error || "The change was rejected. Review this version and your access.");
        return;
      }
    } catch {
      setUncertain(true);
      setError("The outcome is unknown. Refresh and check this version before attempting another change.");
      return;
    }
    onSuccess(completed[intent] + " Â· " + identity(value));
  };
  return <ERPChildDialogForm open title={saving ? (selection.source?.status === "draft" ? "Edit draft" : "New policy draft") : submitLabels[intent]}
    subtitle={initial.policyId + " Â· Version " + initial.version + " Â· " + initial.status}
    mode={viewing ? "view" : "edit"} size={saving ? "lg" : "md"}
    isDirty={!uncertain && (!!reason || (saving && initial !== value))}
    onOpenChange={open => { if (!open) close(); }}
    submitLabel={submitLabels[intent]} submitDisabled={!!issues.length || uncertain}
    onSubmit={submit} bodyClassName="space-y-5"
    recoveryActions={error && <div role="alert" className="space-y-2">
      <p className="text-destructive">{error}</p>
      {uncertain && <Button type="button" variant="outline" onClick={() => router.refresh()}>Refresh versions</Button>}
    </div>}>
    <fieldset disabled={uncertain} className="min-w-0 space-y-5">
      {saving ? <Fields value={value} set={next => { setValue(next); setError(""); }} options={options} />
        : <Review p={initial} options={options} />}
      {intent === "publish" && <p className="font-medium">
        Publication replaces any current version. A different global administrator must publish the saved draft.
      </p>}
      {intent === "revoke" && <p className="font-medium text-destructive">
        This version will stop authorizing work. Pending actions must be checked again.
      </p>}
      {!viewing && <label className="block space-y-1">Change reason *
        <Textarea value={reason} required maxLength={1000} onChange={e => { setReason(e.target.value); setError(""); }} />
      </label>}
      {issues.length > 0 && <ul role="alert" className="list-disc space-y-1 ps-5 text-destructive">
        {issues.map((issue, index) => <li key={index}>{issue}</li>)}
      </ul>}
    </fieldset>
  </ERPChildDialogForm>;
}

export default function PolicyEditor(options: Props) {
  const { policies, canManage, ownDraftKeys } = options;
  const router = useRouter();
  const [selection, select] = useState<Selection | null>(null);
  const [receipt, setReceipt] = useState("");
  const latest = useMemo(() => {
    const versions = new Map<string, number>();
    for (const p of policies) versions.set(p.policyId, Math.max(versions.get(p.policyId) ?? 0, p.version));
    return versions;
  }, [policies]);

  function permitted(p: Policy, intent: Intent) {
    if (intent === "view") return true;
    if (!canManage) return false;
    if (intent === "revoke") return p.status === "published";
    if (latest.get(p.policyId) !== p.version) return false;
    const own = ownDraftKeys.includes(identity(p));
    if (intent === "publish") return p.status === "draft" && !own;
    return p.status !== "draft" || own;
  }

  const columns: ColumnDef<Policy, unknown>[] = [
    { id: "action", header: "Action", size: 220, accessorFn: p => p.action ?? "Default",
      cell: ({ row }) => <Button type="button" variant="link" className="max-w-full justify-start px-0"
        onClick={() => select({ intent: "view", source: row.original, initial: row.original })}>
        <span className="truncate">{row.original.action ?? "Default"}</span>
      </Button> },
    { id: "module", header: "Module", accessorFn: p => p.module ?? "All modules", size: 110 },
    { id: "company", header: "Company", accessorFn: p => company(p, options), size: 170 },
    { id: "branch", header: "Branch", accessorFn: p => branch(p, options), size: 150 },
    { id: "mode", header: "Mode", accessorFn: p => modes[p.mode], size: 165 },
    { accessorKey: "status", header: "Status", size: 105,
      meta: { filter: { type: "select", options: ["draft", "published", "revoked"].map(value => ({ value, label: value })) } } },
    { accessorKey: "version", header: "Version", size: 90 },
    { id: "owner", header: "Owner", accessorFn: p => options.policyOwners[identity(p)] ?? "Unavailable" },
    { id: "inheritance", header: "Inheritance", accessorFn: p => p.inheritGlobal ? "Inherited global" : "Scope only" },
    { id: "from", header: "Effective from", accessorFn: p => formatDate(p.effectiveFrom), size: 185 },
    { id: "until", header: "Effective until", accessorFn: p => p.effectiveUntil ? formatDate(p.effectiveUntil) : "No expiry", size: 185 },
    { accessorKey: "policyId", header: "Policy ID", size: 305 },
    { id: "actions", header: "Actions", size: canManage ? 220 : 85, cell: ({ row: { original: p } }) =>
      <div className="flex gap-1">
        <Button size="sm" variant="outline" onClick={() => select({ intent: "view", source: p, initial: p })}>View</Button>
        {permitted(p, "save") && <Button size="sm" variant="outline"
          onClick={() => select({ intent: "save", source: p, initial: p.status === "draft" ? p : draft(p) })}>
          {p.status === "draft" ? "Edit draft" : "New version"}
        </Button>}
        {permitted(p, "publish") && <Button size="sm"
          onClick={() => select({ intent: "publish", source: p, initial: p })}>Publish</Button>}
        {permitted(p, "revoke") && <Button size="sm" variant="destructive"
          onClick={() => select({ intent: "revoke", source: p, initial: p })}>Revoke</Button>}
      </div> },
  ];
  const source = selection?.source;
  const current = source && policies.find(p => identity(p) === identity(source));
  // Never rebind an open review to a newer server snapshot.
  const stale = selection && (source
    ? !current || JSON.stringify(current) !== JSON.stringify(source) || !permitted(current, selection.intent)
    : !canManage || latest.has(selection.initial.policyId));
  return <section aria-label="Policy versions" className="min-w-0 space-y-2">
    {receipt && <p role="status" className="break-all text-sm">{receipt}</p>}
    <ERPDataTable presentation="worklist" tableId="global-approval-policies" resultsLabel="Policy versions" columns={columns}
      data={policies} enableRowSelection={false} columnPreferenceId={null}
      searchPlaceholder="Search policies and versions" emptyMessage="No matching policy versions."
      toolbarSlot={<>
        <Button variant="outline" onClick={() => router.refresh()}>Refresh</Button>
        {canManage && <Button onClick={() => select({ intent: "save", initial: draft() })}>New policy</Button>}
      </>} />
    {selection && (stale
      ? <ERPChildDialogForm open title="Review the current version" mode="view" size="sm"
          onOpenChange={() => select(null)}>
          <p role="alert">The policy or your access changed. Close this review and check the latest versions.</p>
        </ERPChildDialogForm>
      : <PolicyDialog selection={selection} options={options} close={() => select(null)}
          onSuccess={message => {
            select(null);
            setReceipt(message);
            try { router.refresh(); }
            catch { setReceipt(message + ". Refresh failed. Use Refresh to check the latest versions."); }
          }} />)}
  </section>;
}
