import { describe, expect, it } from "vitest";
import { chatParticipantProjection } from "../chat-summary";

describe("chat participant summaries", () => {
  it("accepts an old list row and the bounded V3 fields", () => {
    expect(chatParticipantProjection.safeParse({kind:"direct",title:"Team"}).success).toBe(true);
    expect(chatParticipantProjection.safeParse({kind:"direct",lastPreview:"Sent",lastSentAt:"2026-12-16T11:22:00.100+00:00",peerPhoto:true,peerReadThrough:"7"}).success).toBe(true);
    expect(chatParticipantProjection.safeParse({kind:"group",lastPreview:"😀".repeat(100),lastSentAt:"2026-12-16T11:22:00Z"}).success).toBe(true);
    expect(chatParticipantProjection.safeParse({kind:"direct",summaryRestricted:true}).success).toBe(true);
  });
  it("rejects protected links, unrestricted photo URLs, stale restricted previews and group receipts", () => {
    for (const row of [
      {kind:"direct",lastSentAt:"2026-12-16T11:22:00Z",lastPreview:"algt-erp://dms/share/some-token"},
      {kind:"direct",lastSentAt:"2026-12-16T11:22:00Z",lastPreview:"https://erp.algt.net/api/mobile/dms/shared#some-token"},
      {kind:"direct",peerPhoto:"https://some.example/person.jpg"},
      {kind:"direct",peerReadThrough:"-40"},
      {kind:"direct",peerPhoto:true,summaryRestricted:true},
      {kind:"direct",lastPreview:"stale",lastSentAt:"2026-12-16T11:22:00Z",summaryRestricted:true},
      {kind:"direct",lastPreview:"a".repeat(101),lastSentAt:"2026-12-16T11:22:00Z"},
      {kind:"direct",lastPreview:"missing time"},
      {kind:"group",peerReadThrough:"19"},
    ]) expect(chatParticipantProjection.safeParse(row).success).toBe(false);
  });
});
