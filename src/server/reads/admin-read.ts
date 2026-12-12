import "server-only";

/** Preserve authorization failures before complete-page checks replace provider errors. */
export class AdminReadDenied extends Error {
  constructor() { super("The administration read was denied."); }
}

export function checkAdminRead<T extends { error: unknown }>(result: T): T {
  const error = result.error;
  if (error && typeof error === "object" && "code" in error &&
      (error.code === "42501" || error.code === "PT403")) {
    throw new AdminReadDenied();
  }
  return result;
}

export function adminReadFailure(error: unknown) {
  return error instanceof AdminReadDenied ? error : null;
}
