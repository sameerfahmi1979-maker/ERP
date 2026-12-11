import { z } from "zod";

const id = z.number().int().positive().safe();
const instant = z.iso.datetime({ offset: true });
const named = z.object({ id, name: z.string() });
const target = {
  approvalRoleId: id, profileId: id, securityRoleId: id, companyId: id, branchId: id.nullable(),
  deputy: z.boolean(), validFrom: instant, validUntil: instant,
};
const metadata = {
  bindingId: z.string().uuid(), reason: z.string().trim().min(1).max(2000),
};

export const bindingCommand = z.discriminatedUnion("kind", [
  z.strictObject({ ...metadata, kind: z.literal("propose"), ...target }),
  z.strictObject({ ...metadata, kind: z.literal("publish") }),
  z.strictObject({ ...metadata, kind: z.literal("revoke") }),
]);
export type BindingCommand = z.infer<typeof bindingCommand>;

export const bindingDirectory = z.object({
  companies: z.array(named),
  branches: z.array(named.extend({ companyId: id })),
  roles: z.array(named.extend({
    companyId: id, scope: z.enum(["company", "branch", "module"]), moduleCode: z.string().nullable(),
    canDelegate: z.boolean(), canApprove: z.boolean(), canReject: z.boolean(),
  })),
  candidates: z.array(z.object({
    assignmentId: id, companyId: id, branchId: id.nullable(), profileId: id, name: z.string(),
    securityRoleId: id, roleCode: z.string(), validUntil: instant.nullable(),
  })),
  items: z.array(z.object({
    ...target, bindingId: metadata.bindingId, name: z.string(), roleCode: z.string(), roleName: z.string(),
    company: z.string(), branch: z.string().nullable(), proposedAt: instant, proposalReason: z.string(),
    proposer: z.string(), publishedAt: instant.nullable(), publicationReason: z.string().nullable(),
    publisher: z.string().nullable(), revokedAt: instant.nullable(), revocationReason: z.string().nullable(),
    revoker: z.string().nullable(), status: z.enum(["proposed", "scheduled", "published", "expired", "revoked"]),
    independent: z.boolean(), eligible: z.boolean(),
  })),
});
export type BindingDirectory = z.infer<typeof bindingDirectory>;
export type BindingItem = BindingDirectory["items"][number];

export function bindingChoices(directory: BindingDirectory, companyId: number | null, branchId: number | null) {
  const branches = directory.branches.filter(b => b.companyId === companyId);
  if (!directory.companies.some(c => c.id === companyId) ||
      (branchId !== null && !branches.some(b => b.id === branchId))) return { branches, roles: [], candidates: [] };
  const roles = directory.roles.filter(r => r.companyId === companyId && (r.canApprove || r.canReject)
    && (r.scope !== "branch" || branchId !== null) && (r.scope !== "module" || !!r.moduleCode));
  const candidates = directory.candidates.filter(c => c.companyId === companyId &&
    (c.branchId === null || c.branchId === branchId));
  return { branches, roles, candidates };
}

export function canPublishBinding(item: BindingItem) {
  return item.status === "proposed" && item.independent && item.eligible;
}

type Period = Pick<BindingItem, "profileId" | "companyId" | "branchId" | "validFrom" | "validUntil">;
export function concurrentDuty(a: Period, b: BindingItem) {
  return a.profileId === b.profileId && a.companyId === b.companyId && a.branchId === b.branchId &&
    b.status !== "revoked" && Date.parse(a.validFrom) < Date.parse(b.validUntil) &&
    Date.parse(b.validFrom) < Date.parse(a.validUntil);
}

export function checkBinding(command: BindingCommand, directory: BindingDirectory, now: number) {
  const row = directory.items.find(i => i.bindingId === command.bindingId);
  if (command.kind !== "propose") {
    if (!row || row.status === "revoked") return "This assignment is no longer available.";
    if (command.kind === "publish" && (!canPublishBinding(row) || Date.parse(row.validUntil) <= now)) {
      return "An independent administrator and a current, eligible assignment are required.";
    }
    return null;
  }
  if (row) return "This proposal already exists. Refresh the list to check its status.";
  const until = Date.parse(command.validUntil);
  if (until <= now || until <= Date.parse(command.validFrom)) return "Choose an end after the start and the current time.";
  if (directory.items.some(other => other.approvalRoleId === command.approvalRoleId && concurrentDuty(command, other))) {
    return "This reviewer already has an overlapping proposal or assignment for the same responsibility.";
  }
  const choices = bindingChoices(directory, command.companyId, command.branchId);
  const role = choices.roles.find(r => r.id === command.approvalRoleId);
  if (!role || (command.deputy && !role.canDelegate)) return "Choose a responsibility allowed for this scope and duty.";
  if (!choices.candidates.some(c => c.profileId === command.profileId && c.securityRoleId === command.securityRoleId &&
      (!c.validUntil || Date.parse(c.validUntil) >= until))) {
    return "Choose one current ERP role assignment covering the entire period.";
  }
  return null;
}
