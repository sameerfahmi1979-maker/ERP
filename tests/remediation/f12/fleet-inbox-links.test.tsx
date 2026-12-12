import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FleetOperationControls } from "@/features/fleet/operation-forms";
import { FleetCustodyPanel } from "@/features/fleet/custody-panel";
import type { OperationDetail } from "@/lib/fleet/operations-contract";
import type { CustodyWorkspace } from "@/lib/fleet/custody-contract";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/server/actions/fleet/operations", () => ({ getOperationsChoices: vi.fn(), saveFleetOperation: vi.fn() }));
vi.mock("@/server/actions/fleet/custody", () => ({
  checkFleetAvailability: vi.fn(), findFleetCustodyAt: vi.fn(), getCustodyChoices: vi.fn(), saveFleetCustody: vi.fn(),
}));
vi.mock("@/server/actions/fleet/assets", () => ({ saveFleetAsset: vi.fn() }));

const rental = {
  id: 33, kind: "rental", revision: 2, status: "authorized", authorization: "ABC", can_approve: true,
  can_approve_handover: true, can_commercial: true, legs: [], proofs: [], usage: [],
  terms: [{ id: 4, approved: false, lpo: "OTHER" }, { id: 5, approved: false, lpo: "EXACT" }],
  statements: [{ id: 6, approved: false }, { id: 7, approved: true }],
  assignments: [{ id: 8, state: "planned", handover_approved: false, from: null, until: null }],
} as unknown as OperationDetail;
const review = (token: string, data = rental) => renderToStaticMarkup(
  <FleetOperationControls review={token} data={data} choices={{ assets: [], scopes: [], parties: [], sites: [], workers: [] }} />
);
it("selects the exact pending terms, statement, assignment or order without submitting", () => {
  expect(review("terms.5.2")).toContain("EXACT");
  expect(review("terms.5.2")).not.toContain("OTHER");
  expect(review("statement.6.2")).toContain('value="6" selected');
  expect(review("handover.8.2")).toContain('value="8" selected');
  expect(review("trip.33.2", { ...rental, kind: "trip", status: "requested" })).toContain("Authorize request");
  expect(review("rental.33.2", { ...rental, status: "requested" })).toContain("Authorize request");
});
it.each(["terms.5.1", "terms.99.2", "statement.7.2", "handover.5.2", "trip.33.2", "start.5.2", ""])
("keeps an unavailable review closed for %s", token => {
  expect(review(token)).toContain("no longer pending");
  expect(review(token)).not.toContain("<form");
});
it("never opens commercial review after permission loss", () => {
  expect(review("terms.5.2", { ...rental, can_commercial: false })).not.toContain("<form");
});
it("opens only the named pending loan and closes it after decision", () => {
  const loan = { id: 10, commitment: null, revision: null, employee_name: "A", site_name: "Site",
    start: "2026-12-11T04:00:00Z", until: "2026-12-12T04:00:00Z", status: "pending", can_review: true };
  const workspace = { asset: 1, can_approve: true, policies: [], signed_choices: [], commitments: [], holds: [],
    loans: [loan, { ...loan, id: 11 }] } as unknown as CustodyWorkspace;
  const open = () => renderToStaticMarkup(<FleetCustodyPanel workspace={workspace} loan="10" choices={{workers: [], sites: []}} />);
  expect(open()).toContain('value="10" selected');
  expect(open()).not.toContain('value="11"');
  loan.status = "approved";
  expect(open()).toContain("no longer pending");
  expect(open()).not.toContain("Approve loan");
});
