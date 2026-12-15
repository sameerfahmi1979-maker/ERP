import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import { AGENT_CONTROL_STAGES } from "../controls";
import { changeAgentControl, inspectAgentControl } from "@/server/actions/ai-agent-center";
import { createClient } from "@/lib/supabase/server";

vi.mock("@/lib/rbac/check", () => ({ getAuthContext: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

const scope = { companyId: 1, branchId: 11, agent: "dms.intake" };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function operator(permission: string) {
  vi.stubEnv("DMS_AGENT_CENTER_CONTROL_API_ENABLED", "true");
  vi.mocked(getAuthContext).mockResolvedValue({
    profile: { must_change_password: false } as AuthContext["profile"],
    email: null, roleCodes: ["operator"], permissionCodes: [permission], isAccountActive: true, accountStatus: "active",
    roleAssignments: [{ roleId: 1, roleCode: "operator", ownerCompanyId: 1, branchId: 11, permissionCodes: [permission] }],
  });
  const rpc = vi.fn().mockResolvedValue({ data: null, error: { code: "40001" } });
  vi.mocked(createClient).mockResolvedValue({ rpc } as unknown as Awaited<ReturnType<typeof createClient>>);
  return rpc;
}

describe("scope controls server boundary", () => {
  it.each(Object.entries(AGENT_CONTROL_STAGES))(
    "routes %s to its own %s control and keeps schedule authority separate",
    async (agent, stage) => {
      const command = {
        ...scope, agent, reason: "Fixture", expectedRevision: 9, requestId: "00000000-0000-4000-8000-000000000012",
      };
      const schedule = {
        ...command, action: "configure", mode: "recommend", intervalMinutes: 0.5,
        timeZone: "Asia/Dubai", maxConcurrency: 1, batchLimit: 5,
      };
      const expected = { p_company: 1, p_branch: 11, p_stage: stage };
      const operate = operator("dms.agents.operate");
      await inspectAgentControl({ ...scope, agent });
      expect(operate).toHaveBeenCalledWith("dms_pipeline_agent_control", expect.objectContaining({
        ...expected, p_action: "inspect",
      }));
      for (const action of ["on", "off", "pause", "resume", "run_now"]) {
        expect(await changeAgentControl({ ...command, action })).toEqual({ ok: false, reason: "conflict" });
        expect(operate).toHaveBeenLastCalledWith("dms_pipeline_agent_control", expect.objectContaining({
          ...expected, p_action: action, p_expected_version: 9, p_request: command.requestId,
        }));
      }
      for (const invalid of [schedule, { ...command, action: "off", branchId: 12 }, { ...command, action: "on", companyId: 2 }]) {
        expect(await changeAgentControl(invalid)).toEqual({ ok: false, reason: "denied" });
      }
      expect(operate).toHaveBeenCalledTimes(6);
      const configure = operator("dms.agents.schedule");
      expect(await changeAgentControl({ ...command, action: "on" })).toEqual({ ok: false, reason: "denied" });
      expect(await changeAgentControl(schedule)).toEqual({ ok: false, reason: "conflict" });
      expect(configure).toHaveBeenCalledExactlyOnceWith("dms_pipeline_agent_control", expect.objectContaining({
        ...expected, p_action: "configure", p_interval_minutes: 0.5, p_time_zone: "Asia/Dubai",
      }));
    },
  );

  it("does not reach the database when no authoritative worker is configured", async () => {
    vi.stubEnv("DMS_AGENT_CENTER_CONTROL_API_ENABLED", "false");
    expect(await inspectAgentControl(scope)).toBeNull();
    expect(await changeAgentControl({ ...scope, action: "pause", expectedRevision: 0,
      requestId: "00000000-0000-4000-8000-000000000012", reason: "Operator test" })).toEqual({ ok: false, reason: "unavailable" });
    expect(getAuthContext).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("validates action reason and rejects invented agent keys", async () => {
    vi.stubEnv("DMS_AGENT_CENTER_CONTROL_API_ENABLED", "true");
    expect(await changeAgentControl({ ...scope, agent: "anything", action: "pause", reason: "" })).toEqual({ ok: false, reason: "invalid" });
    expect(getAuthContext).not.toHaveBeenCalled();
  });
});
