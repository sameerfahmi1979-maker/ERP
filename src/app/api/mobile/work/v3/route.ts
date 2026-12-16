import { withMobileToken } from "@/lib/supabase/mobile-request";
import { MobileSessionError, requireMobileAuthContext } from "@/server/mobile/session-authority";
import { workCommand } from "@/server/mobile/v3-contract";
import { feed } from "@/server/mobile/v3-feed";
import { decide } from "@/server/mobile/v3-approvals";
import { notifications } from "@/server/mobile/v3-activity";

export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store", Vary: "Authorization", "X-Content-Type-Options": "nosniff" };
const fail = (status:number,error:string) => Response.json({success:false,error},{status,headers});

async function read(request:Request) {
  if (!request.body || request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return;
  const reader = request.body.getReader();
  try {
    const chunks:Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) { await reader.cancel(); return; }
      chunks.push(value);
    }
    return workCommand.safeParse(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))));
  } catch { return; }
  finally { reader.releaseLock(); }
}

export async function POST(request:Request) {
  const bearer = request.headers.get("authorization") ?? "";
  const token = bearer.length<=8192 && /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(bearer)?.[1];
  if (!token) return new MobileSessionError("authentication_required").response(headers);
  const parsed = await read(request);
  if (!parsed?.success) return fail(422,"Check your request and try again.");
  const command = parsed.data;
  try {
    return await withMobileToken(token,async()=>{
      const ctx = await requireMobileAuthContext();
      const data = command.op === "feed" ? await feed(ctx,command.home,command.page,command.after)
        : command.op === "decide" ? await decide(ctx,command)
        : await notifications(ctx,command);
      return Response.json({success:true,data},{headers});
    });
  } catch (error) {
    if (error instanceof MobileSessionError) return error.response(headers);
    const status = error instanceof Error && "status" in error ? error.status : null;
    if (status === 409 || status === 404) return fail(status,"This item has changed. Refresh your work.");
    if (status === 403 || status === 401) return fail(status,"Your access has changed. Refresh your work.");
    if (status === 400 || status === 422) return fail(status,"Check this action and any required reason.");
    return fail(503,command.op === "decide"
      ? "The outcome is unconfirmed. Check the record before trying again."
      : "Your work could not be loaded. Try again.");
  }
}
