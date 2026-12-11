import type { ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
import { readApprovalCoverage } from "@/server/reads/global-approval-simulator";
import { SimulatorPanel } from "./simulator-panel";

export async function ApprovalSimulator({ policies }: { policies: readonly ApprovalPolicyVersion[] }) {
  const result = await readApprovalCoverage();
  if (result.status === "denied") return <p role="alert">You do not have access to the approval simulator.</p>;
  return <SimulatorPanel snapshot={result.status === "ok" ? result.snapshot : null} policies={policies} />;
}
