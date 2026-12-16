import { pttRelayFrameRoute } from "@/server/communications/ptt-relay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type FrameContext = { params: Promise<{ leaseId: string; sequence: string }> };

export async function GET(request: Request, context: FrameContext) {
  return pttRelayFrameRoute(request, await context.params);
}

export async function PUT(request: Request, context: FrameContext) {
  return pttRelayFrameRoute(request, await context.params);
}
