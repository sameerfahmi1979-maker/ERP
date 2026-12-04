import "server-only";

/** Use only for explicit company-owned scope. Branch controls have their own contract. */
export function isDmsFourCompanyScopeEnabled(companyId: number): boolean {
  return process.env.DMS_FOUR_WORKER_COMPANY_SCOPE_ENABLED === "1" &&
    process.env.DMS_FOUR_WORKER_COMPANY_SCOPE_ID === String(companyId);
}
