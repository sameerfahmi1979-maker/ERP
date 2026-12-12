import { dubaiBusinessDate } from "@/lib/dubai-calendar";

type QueryValue = string | string[] | undefined;

// Never resolve a malformed scope or a partial link to the user's default branch.
export function payrollScope<T>(
  scopes: readonly T[] | null | undefined,
  { scope, company, branch }: Record<string, QueryValue>,
  key: (item: T) => string,
) {
  const requested = scope !== undefined || company !== undefined || branch !== undefined;
  const match = typeof scope === "string" && company === undefined && branch === undefined
    ? scope
    : scope === undefined && typeof company === "string" && typeof branch === "string"
      ? company + "." + branch : undefined;
  return {
    requested,
    scope: requested ? scopes?.find(item => key(item) === match) : scopes?.length === 1 ? scopes[0] : undefined,
  };
}

// Accept a month or the first day of a month. A terminal -01 may be January itself.
export function payrollPeriod(value: QueryValue) {
  if (value === undefined) return { month: dubaiBusinessDate().slice(0, 7), invalidMonth: false };
  const month = typeof value === "string" && /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])(?:-01)?$/.test(value)
    ? value.slice(0, 7) : "";
  return { month, invalidMonth: !month };
}
