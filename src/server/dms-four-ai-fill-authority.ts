import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { canUseApplication, isGlobalAdmin, type AuthContext } from "@/lib/rbac/check";

export type DmsFourFillDispatch = "ocr" | "analysis_first" | "analysis_second" | "completion_image";

export type DmsFourFillAuthority = {
  uploadSessionId: number;
  actorId: number;
  companyId: number;
  branchId: number | null;
  sourceSha256: string;
  operationId: string;
  fenceActive: () => Promise<boolean>;
  transition: (input: { sessionCode: string; status: string; from: string; to: string; revision: string }) => Promise<string | null>;
  reserveDispatch: (phase: DmsFourFillDispatch, claimAt: string, inputDigest?: string) => Promise<boolean>;
  readProfileRevision: (typeId: number) => Promise<string | null>;
  reset: (request: Record<string, unknown>) => Promise<unknown>;
  publish: (publication: { p_session: number; p_code: string; p_claim_at: string; p_job: number; p_result: number }) => Promise<boolean>;
};

const fillAuthority = new AsyncLocalStorage<DmsFourFillAuthority>();

export function withDmsFourFillAuthority<T>(authority: DmsFourFillAuthority, work: () => T): T {
  return fillAuthority.run(authority, work);
}

export function currentDmsFourFillAuthority() {
  return fillAuthority.getStore();
}

export function hasDmsFourFillAuthority(authority: Pick<DmsFourFillAuthority, "actorId" | "companyId" | "branchId">, ctx: AuthContext) {
  if (!canUseApplication(ctx) || ctx.profile?.id !== authority.actorId || isGlobalAdmin(ctx)) return false;
  const permissions = ctx.roleAssignments?.filter(assignment =>
    assignment.ownerCompanyId === authority.companyId && assignment.branchId === authority.branchId)
    .flatMap(assignment => assignment.permissionCodes) ?? [];
  return ["dms.documents.upload", "dms.documents.preview", "dms.documents.review_ai"].every(code => permissions.includes(code));
}

export function matchesDmsFourFillSource(authority: DmsFourFillAuthority, sessionId: number, source: Record<string, unknown>) {
  return sessionId === authority.uploadSessionId && source.owning_company_id === authority.companyId &&
    source.owning_branch_id === authority.branchId && typeof source.sha256_hash === "string" &&
    source.sha256_hash.toLowerCase() === authority.sourceSha256;
}
