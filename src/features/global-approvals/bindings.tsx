import { getApprovalBindingDirectory } from "@/server/actions/global-approvals/bindings";
import { ApprovalBindingPanel } from "./binding-panel";

export default async function ApprovalBindings() {
  const directory = await getApprovalBindingDirectory();
  if (!directory) return <p role="alert">Approval role assignments are unavailable. Check your Global System access and refresh.</p>;
  return <ApprovalBindingPanel directory={directory} />;
}
