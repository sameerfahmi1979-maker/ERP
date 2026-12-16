import { z } from "zod";

// Identifiers select a fresh, server-authorized record. Clients cannot supply a
// destination, a permission set, a reviewer identity or a proposed new state.
const offset = z.int().positive().optional();
const cursors = z.strictObject({mine:offset,proposals:offset,services:offset,serviceReview:offset});
export type Cursors = z.infer<typeof cursors>;
export const workCommand = z.union([
  z.strictObject({op:z.literal("feed"),home:z.boolean(),page:z.int().min(1).max(100000).default(1),after:cursors.optional()}),
  z.strictObject({op:z.literal("decide"),id:z.string().trim().min(1).max(240),
    revision:z.string().min(1).max(160),action:z.enum(["approve","reject","review"]),
    operationId:z.uuid(),reason:z.string().trim().max(500).default("")}),
  z.strictObject({op:z.literal("notifications"),page:z.int().min(1).max(100000)}),
  z.strictObject({op:z.literal("notifications"),notificationId:z.int().positive(),markRead:z.boolean()})
]);

export type WorkItem = {
  id:string;
  title:string;
  reference:string;
  summary:string;
  status:string;
  area:string;
  priority:string;
  due:string|null;
  group:"work"|"approval"|"request";
  actions:string[];
  target:{kind:string;[key:string]:unknown};
  revision:string;
  [key:string]:unknown;
};
