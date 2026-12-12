import { dubaiBusinessDate } from "@/lib/dubai-calendar";

type QueryValue = string | string[] | undefined;

// Never resolve a malformed scope or a partial link to the user's default branch.
export function payrollScope<T>(
  scopes: readonly T[] | null | undefined,
  params: Record<string, QueryValue>,
  key: (item: T) => string,
) {
  const { scope, company, branch } = params;
  // Record links must never fall back to a newly assigned single branch.
  const requested = scope !== undefined || company !== undefined || branch !== undefined ||
    params.eos !== undefined || pinnedPeriod(params);
  const match = typeof scope === "string" && company === undefined && branch === undefined
    ? scope
    : scope === undefined && typeof company === "string" && typeof branch === "string"
      ? company + "." + branch : undefined;
  return {
    requested,
    scope: requested ? scopes?.find(item => key(item) === match) : scopes?.length === 1 ? scopes[0] : undefined,
  };
}

// A pinned result belongs to a specific period. The current Dubai month
// is an initial default only when browsing without a record.
function pinnedPeriod(params: Record<string, QueryValue>) {
  return params.version !== undefined || params.review !== undefined ||
    params.delivery_history !== undefined || params.bank_history !== undefined;
}

export function workspacePeriod(params: Record<string, QueryValue>) {
  return payrollPeriod(pinnedPeriod(params) ? params.month ?? "" : params.month);
}

// Accept a month or the first day of a month. A terminal -01 may be January itself.
export function payrollPeriod(value: QueryValue) {
  if (value === undefined) return { month: dubaiBusinessDate().slice(0, 7), invalidMonth: false };
  const month = typeof value === "string" && /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])(?:-01)?$/.test(value)
    ? value.slice(0, 7) : "";
  return { month, invalidMonth: !month };
}
