import { communicationRoute, CommunicationHttpError, requireMobileCommunication } from "@/server/communications/http";
import { pttRelayModeSelected } from "@/server/communications/providers/config";
import { uploadPttRecording } from "@/server/communications/ptt-recordings";
export const runtime = "nodejs";
export async function POST(request: Request, context: {params: Promise<{id: string}>}) {
  return communicationRoute(request, async actor => {
    requireMobileCommunication(request);
    if (pttRelayModeSelected()) throw new CommunicationHttpError("temporarily_unavailable");
    return uploadPttRecording(request, (await context.params).id, actor);
  });
}
