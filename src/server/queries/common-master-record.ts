import "server-only";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";

type Client = Awaited<ReturnType<typeof createClient>>;
type RecordRead<T> =
  | { success: true; data: T; kind?: never; error?: never }
  | { success: false; data?: never; kind: "invalid" | "forbidden" | "not_found" | "failed"; error: string };

export async function readCommonMasterRecord<T extends { id: number }>(
  id: number,
  canView: (ctx: AuthContext) => boolean,
  read: (client: Client) => PromiseLike<{ data: T | null; error: { code: string } | null }>,
): Promise<RecordRead<T>> {
  const failed = { success: false, kind: "failed", error: "The record could not be loaded. Try again." } as const;
  const forbidden = { success: false, kind: "forbidden", error: "Permission denied" } as const;
  if (!Number.isSafeInteger(id) || id <= 0) return { success: false, kind: "invalid", error: "Invalid record identifier." };
  try {
    if (!canView(await getAuthContext())) return forbidden;
    const { data, error } = await read(await createClient());
    if (error) return error.code === "42501" ? forbidden : failed;
    // Missing and outside row-level scope deliberately share one outcome.
    if (data === null) return { success: false, kind: "not_found", error: "Record not found." };
    return data?.id === id ? { success: true, data } : failed;
  } catch {
    return failed;
  }
}

export async function readCommonMasterChoices<T>(
  read: (client: Client) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[] | null> {
  try {
    const { data, error } = await read(await createClient());
    return !error && Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}
