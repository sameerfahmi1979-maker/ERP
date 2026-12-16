import { z } from "zod";
import { decimal } from "./contracts";

// Optional fields on the original participant response. No client controls these fields.
export const chatParticipantProjection = z.object({
  kind: z.enum(["direct", "group"]),
  lastSentAt: z.iso.datetime({offset:true}).optional(),
  lastPreview: z.string().max(200).refine(value => Array.from(value).length <= 100 &&
    !/\/api\/mobile\/dms\/shared#|algt-erp:\/\/dms\/share\//iu.test(value)).optional(),
  peerPhoto: z.boolean().optional(),
  peerReadThrough: decimal.optional(),
  summaryRestricted: z.literal(true).optional(),
}).refine(row =>
  (row.lastPreview === undefined) === (row.lastSentAt === undefined) &&
  (!row.summaryRestricted || row.lastPreview === undefined) &&
  (row.kind === "direct" && !row.summaryRestricted ||
    row.peerPhoto === undefined && row.peerReadThrough === undefined));

export const chatSyncProjection = z.object({ conversations: z.array(chatParticipantProjection).max(100) });
