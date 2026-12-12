"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { ERPCombobox, type ERPComboboxProps } from "@/components/erp/combobox";
import { ERPChildDialogForm } from "@/components/erp/erp-child-dialog-form";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  validateApprovalPolicyVersion, validateApprovalPublication,
  type ApprovalPolicyVersion as Policy, type ApprovalStep,
} from "@/lib/global-approvals/policy";
import { saveGlobalApprovalPolicy } from "@/server/actions/global-approvals/policies";
import { approvalPolicyIssues, approvalPolicySupport, supportsApprovalPolicy } from "@/lib/global-approvals/policy-support";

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
  single: "Manual Approval · Single", multiple: "Manual Approval · Multiple",
  automatic: "Automatic Approval", exception_only: "Exception Only",
} satisfies Record<Policy["mode"], string>;
const modeLabel = (p: Policy) => modes[p.mode];
const actionNames: Record<string, string> = {
  "dms.document.file": "File an Emirates ID",
  "admin.access.grant": "Grant access",
  "hr.wps.release": "Release payroll",
  "hr.settlement.release": "Release final settlement",
  "reports.email.send": "Send report by email",
};
const supportedActions = (options: Props) => options.actionOptions.filter(code =>
  approvalPolicySupport(code).modes.length > 0);
const roleRules = [{ value: "one", label: "One assignee" }, { value: "all", label: "All assignees" }];
const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";
const option = (item: Option) => ({ value: item.id, label: item.name });
const identity = (p: Policy) => p.policyId + ":" + p.version;
const formatDate = (time: string) => Number.isFinite(Date.parse(time))
  ? new Date(time).toISOString().replace("T", " ").replace(/(\.000)?Z$/, " UTC") : "Choose a date";
const newStep = (): ApprovalStep => ({ roleId: 0, rule: "one" });
const eligibleRoles = (options: Props, p: Policy) =>
  options.roleOptions.filter(role => p.companyId !== null && role.companyId === p.companyId &&
    (role.moduleCode === null || role.moduleCode.toLowerCase() === p.module) &&
    (role.scope === "company" || (role.scope === "branch" && p.branchId !== null) ||
      (role.scope === "module" && role.moduleCode !== null)));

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
  minEvidenceQuality: "Minimum evidence quality (0–100)",
} as const;

const conditionLabels: Record<string, string> = { ...textConditions, ...numberConditions, risk: "Risk" };

function PolicyAvailability({ actions }: { actions: string[] }) {
  const labels = { central: "Manual Approval", native: "Module workflow", hold: "On hold",
    paused: "Automatic Approval or Exception Only · Workers paused", unknown: "Unavailable" };
  return <details className="space-y-3 rounded-md border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Approval modes and availability by action ({actions.length})</summary>
    <ul className="list-disc space-y-1 ps-5">
      <li><strong>Manual Approval</strong> requires one reviewer, all assignees or a sequence of stages.</li>
      <li><strong>No Approval</strong> applies to ordinary role assignments only when the access check classifies them as routine. Sensitive grants require independent review.</li>
      <li><strong>Automatic Approval</strong> is limited to qualified Emirates ID files. Publishing a policy does not start DMS workers.</li>
      <li><strong>Exception Only</strong> uses the same filing checks and requires a named review route for exceptions.</li>
    </ul>
    <dl className="divide-y">
      {actions.map(action => {
        const support = approvalPolicySupport(action);
        return <div key={action} className="grid gap-1 py-2 sm:grid-cols-[minmax(0,15rem)_1fr]">
          <dt className="break-words font-medium">{action}</dt>
          <dd><strong>{labels[support.kind]}</strong> · {support.reason}</dd>
        </div>;
      })}
    </dl>
  </details>;
}

function Fields({ value: p, set, options }: { value: Policy; set: (value: Policy) => void; options: Props }) {
  const fixedTarget = p.version > 1;
  const roles = eligibleRoles(options, p);
  const patch = (change: Partial<Policy>) => set({ ...p, ...change });
  const support = approvalPolicySupport(p.action);
  const available = supportedActions(options);
  const modeChoices = support.modes;
  const filing = p.action === "dms.document.file";
  const modeSelected = modeChoices.includes(p.mode);
  const allows = (key: keyof Policy["conditions"]) => support.selectors.includes(key);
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
      <legend className="font-semibold">1. Choose the scope and action</legend>
      {!fixedTarget && p.action && <p className="text-xs text-muted-foreground">Changing actions clears the subtype. Switching to or from DMS filing also clears the route and conditions.</p>}
      <div className={grid}>
        <Choice label="Action" disabled={fixedTarget} required value={p.action} placeholder="Choose an action"
          options={available.map(value => ({ value, label: actionNames[value] ?? value, code: value }))}
          onValueChange={action => {
            if (typeof action !== "string" || !available.includes(action)) return;
            // Never infer an automatic decision from the action or reuse a treasury revision as a filing profile.
            const next = { ...p, action, module: action.split(".")[0], subtype: null };
            if (filing || action === "dms.document.file") {
              next.conditions = {};
              next.steps = [newStep()];
              next.mode = "single";
              delete next.fallback;
            }
            set(next);
          }} />
        <Choice label="Company" disabled={fixedTarget} required value={p.companyId} options={options.companyOptions.map(option)}
          placeholder="Choose a company" onValueChange={id => {
            const companyId = id === null ? null : Number(id);
            const clearRole = (step: ApprovalStep) => ({ ...step, roleId: 0 });
            patch({ companyId, branchId: null, inheritGlobal: false, steps: p.steps.map(clearRole),
              ...(p.fallback ? { fallback: p.fallback.map(clearRole) } : {}) });
          }} />
        {support.branchAllowed && <Choice label="Branch" required={filing} value={p.branchId} disabled={fixedTarget || p.companyId === null}
          options={options.branchOptions.filter(b => b.companyId === p.companyId).map(option)}
          placeholder={filing ? "Choose a branch" : "All company branches"}
          onValueChange={id => patch({ branchId: id === null ? null : Number(id) })} />}
        {!support.branchAllowed && p.branchId !== null && !fixedTarget &&
          <Button variant="outline" type="button" onClick={() => patch({ branchId: null })}>Use company scope</Button>}
        {p.action && (support.subtypes
          ? <Choice label={filing ? "Document type" : "Subtype"} required={filing} disabled={fixedTarget} value={p.subtype}
              placeholder={p.subtype ?? (filing ? "Choose a document type" : "All subtypes")}
              options={support.subtypes.map(value => ({ value, label: value }))}
              onValueChange={value => patch({ subtype: value ? String(value) : null })} />
          : <label>Report code<Input value={p.subtype ?? ""} disabled={fixedTarget} placeholder="All reports"
              onChange={e => patch({ subtype: e.target.value || null })} /></label>)}
        {dateField("effectiveFrom", "Effective from (UTC) *")}
        {dateField("effectiveUntil", "Effective until (UTC)")}
      </div>
    </fieldset>
    <section className="space-y-2" aria-label="Approval route">
      <h3 className="font-semibold">2. Choose the approval route</h3>
      <p className="text-sm text-muted-foreground">{p.action ? support.reason : "Choose an action to see its approval route."}</p>
      {filing && <p className="text-sm">Only qualified Emirates ID layouts L3, L3-scan and L3-scan-unlinked are eligible. Filing also requires independent AI Quality approval and duplicate clearance.</p>}
      {p.action && <>
        <Choice label="Approval mode" value={modeSelected ? p.mode : null} required placeholder="Choose an approval mode"
          options={modeChoices.map(value => ({ value, label: modes[value] }))}
          onValueChange={value => {
            const mode = modeChoices.find(choice => choice === value);
            if (!mode || mode === p.mode) return;
            const first = p.steps[0] ?? newStep();
            const steps = mode === "single" ? [{ ...first, rule: "one" as const }] :
              mode === "multiple" ? [first, newStep()] : [];
            patch({ mode, steps, ...(mode === "exception_only" && !p.fallback ? { fallback: [newStep()] } : {}) });
          }} />
        {filing && <label className="block">Active AI Fill profile hash (required to publish)
          <Input value={p.conditions.revision ?? ""} spellCheck={false} autoCapitalize="none"
            onChange={e => condition("revision", e.target.value)} />
        </label>}
        {modeSelected && (p.mode === "single" || p.mode === "multiple") &&
          <Stages title="Approval stage" steps={p.steps} roles={roles} single={p.mode === "single"}
            onChange={steps => patch({ steps })} />}
        {modeSelected && p.mode === "exception_only" &&
          <Stages title="Exception stage" steps={p.fallback ?? []} roles={roles}
            onChange={fallback => patch({ fallback })} />}
        {p.fallback && p.mode !== "exception_only" && <Button type="button" variant="outline" onClick={() => {
          const next = { ...p };
          delete next.fallback;
          set(next);
        }}>Remove unsupported exception route</Button>}
      </>}
    </section>
    {p.action && <details className="space-y-2" open={Object.keys(p.conditions).some(key => !filing || key !== "revision")}>
      <summary className="cursor-pointer font-medium">Optional conditions</summary>
      <p className="text-xs text-muted-foreground">Every specified condition must match. Blank fields leave that fact unrestricted.</p>
      <div className={grid}>
        {support.risk && <Choice label="Risk" value={p.conditions.risk ?? null} options={[{ value: support.risk, label: support.risk }]}
          placeholder={p.conditions.risk ?? "Any risk"} onValueChange={value => condition("risk", value)} />}
        {filing && <Choice label="Document family" value={p.conditions.documentFamily ?? null}
          placeholder={p.conditions.documentFamily ?? "No extra condition"} options={[{ value: "EMIRATES_ID", label: "Emirates ID" }]}
          onValueChange={value => condition("documentFamily", value)} />}
        {!filing && Object.entries(textConditions).map(([key, label]) => !allows(key as keyof typeof textConditions) ? null : <label key={key}>{label}
          <Input value={p.conditions[key as keyof typeof textConditions] ?? ""}
            onChange={e => condition(key, key === "currency" ? e.target.value.toUpperCase() : e.target.value)} />
        </label>)}
        {Object.entries(numberConditions).map(([key, label]) => !allows(key as keyof typeof numberConditions) ? null : <label key={key}>{label}
          <Input type="number" min={0} step={1}
            value={p.conditions[key as keyof typeof numberConditions] ?? ""}
            onChange={e => condition(key, e.target.value === "" ? null : e.target.valueAsNumber)} />
        </label>)}
      </div>
      {Object.keys(p.conditions).map(key => allows(key as keyof Policy["conditions"]) ? null :
        <Button type="button" variant="outline" key={key} onClick={() => condition(key, null)}>
          Remove unsupported condition · {conditionLabels[key]}
        </Button>)}
    </details>}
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

function Review({ p, options, editing = false }: { p: Policy; options: Props; editing?: boolean }) {
  const roles = eligibleRoles(options, p);
  const pendingMode = editing && !supportsApprovalPolicy(p.action, p.mode);
  const stageName = (s: ApprovalStep) =>
    (roles.find(role => role.id === s.roleId)?.name ?? (s.roleId ? "Unavailable role" : "Select a role")) +
    (s.rule === "all" ? " (all assignees)" : " (one assignee)");
  const facts = [
    ["Policy owner", options.policyOwners[identity(p)] ?? (editing ? "You, when saved" : "Unavailable")],
    ["Scope", editing && p.companyId === null ? "Choose a company" :
      [company(p, options), branch(p, options), p.inheritGlobal ? "Inherited by companies" : null].filter(Boolean).join(" · ")],
    ["Target", editing && !p.action ? "Choose an action" :
      [p.module ?? "All modules", p.action ?? "Default", p.subtype].filter(Boolean).join(" · ")],
    ["Effective from", formatDate(p.effectiveFrom)],
    ["Effective until", p.effectiveUntil ? formatDate(p.effectiveUntil) : "No expiry"],
    ["Mode", pendingMode ? "Choose an approval mode" : modeLabel(p)],
    ...(!editing ? [["Effect on workflow", approvalPolicySupport(p.action).reason]] : []),
    ["Approval stages", pendingMode ? "Choose an approval mode" :
      p.steps.map(stageName).join(" → ") || "No human stages"],
    ...(p.fallback ? [["Exception stages", p.fallback.map(stageName).join(" → ")]] : []),
    ["Conditions", Object.entries(p.conditions).map(([key, value]) =>
      (key === "revision" && p.action === "dms.document.file" ? "AI Fill profile hash" : conditionLabels[key]) + " = " + value
    ).join(" · ") || "No additional conditions"],
  ];
  return <dl className="grid gap-2 break-words sm:grid-cols-[10rem_minmax(0,1fr)]">
    {facts.map(([field, value]) => <div className="contents" key={field}>
      <dt className="font-medium">{field}</dt><dd className="min-w-0 break-words">{value}</dd>
    </div>)}
  </dl>;
}

function problems(p: Policy, intent: Intent, options: Props) {
  if (intent === "revoke" || intent === "view") return [];
  if (intent === "save" && !p.action) return ["Choose an action and a company to configure the approval route."];
  if (!supportsApprovalPolicy(p.action, p.mode)) return ["Choose an available approval mode."];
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
  return [...new Set([...errors, ...approvalPolicyIssues(p)].map(message =>
    /^steps\.\d+\.roleId:/.test(message) ? "Choose an available approval role for every stage." : message))];
}

const submitLabels = { save: "Save draft", publish: "Publish policy", revoke: "Revoke policy", view: "Policy details" };
const completed = { save: "Draft saved", publish: "Policy published", revoke: "Policy revoked" };

function PublicationCheck({ p, options }: { p: Policy; options: Props }) {
  const proposed = { ...p, status: "published" as const };
  const errors = validateApprovalPublication(proposed, options.policies);
  if (errors.some(message => message.includes("overlaps this scope"))) {
    const conflict = options.policies.find(row => row.status === "published" && row.policyId !== p.policyId &&
      validateApprovalPublication(proposed, [row]).some(message => message.includes("overlaps this scope")));
    return <p className="text-destructive">
      Publication blocked by a conflicting policy{conflict && <> · {conflict.policyId} · Version {conflict.version} · {options.policyOwners[identity(conflict)] ?? "Owner unavailable"}</>}.
      {" "}Change the scope, dates or conditions before publishing.
    </p>;
  }
  if (errors.length) return <p className="text-muted-foreground">Complete the policy to check for conflicts.</p>;
  return <p className="text-muted-foreground">No overlap found in the loaded policies. The server checks again at publication.</p>;
}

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
    onSuccess(completed[intent] + " · " + identity(value));
  };
  return <ERPChildDialogForm open title={saving ? (selection.source?.status === "draft" ? "Edit draft" : "New policy draft") : submitLabels[intent]}
    subtitle={initial.policyId + " · Version " + initial.version + " · " + initial.status}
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
      {saving && <Fields value={value} set={next => { setValue(next); setError(""); }} options={options} />}
      <section aria-label="Policy summary" className="min-w-0 space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
        <h3 className="font-semibold">{saving ? "3. Review your draft" : "Policy summary"}</h3>
        <Review p={value} options={options} editing={saving} />
        {(saving || intent === "publish") && <PublicationCheck p={value} options={options} />}
      </section>
      {saving && <div className="space-y-1 text-sm">
        <p>Saving creates a draft. A different global administrator must publish it.</p>
        <p>Publishing does not assign reviewers, enable treasury review or start DMS workers.</p>
      </div>}
      {intent === "publish" && <p className="font-medium">
        Publication replaces any current version. A different global administrator must publish the saved draft.
        Publishing does not assign reviewers, enable treasury review or start DMS workers.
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
    if (latest.get(p.policyId) !== p.version || !p.action || !options.actionOptions.includes(p.action) ||
        !supportsApprovalPolicy(p.action, p.mode)) return false;
    const own = ownDraftKeys.includes(identity(p));
    if (intent === "publish") return p.status === "draft" && !own;
    // A successor must retain the original target, including company, branch and subtype.
    if (p.version > 1 || p.status !== "draft") {
      const support = approvalPolicySupport(p.action);
      if (!p.companyId || (p.action === "dms.document.file" && (!p.branchId || !p.subtype)) ||
          (p.branchId !== null && !support.branchAllowed) ||
          (p.subtype && support.subtypes && !support.subtypes.includes(p.subtype))) return false;
    }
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
    { id: "mode", header: "Mode", accessorFn: modeLabel, size: 220 },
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
    <PolicyAvailability actions={options.actionOptions} />
    {receipt && <p role="status" className="break-all text-sm">{receipt}</p>}
    <ERPDataTable presentation="worklist" tableId="global-approval-policies" resultsLabel="Policy versions" columns={columns}
      data={policies} enableRowSelection={false} columnPreferenceId={null}
      searchPlaceholder="Search policies and versions" emptyMessage="No matching policy versions."
      toolbarSlot={<>
        <Button variant="outline" onClick={() => router.refresh()}>Refresh</Button>
        {canManage && supportedActions(options).length > 0 && <Button onClick={() => select({ intent: "save", initial: draft() })}>New policy</Button>}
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
