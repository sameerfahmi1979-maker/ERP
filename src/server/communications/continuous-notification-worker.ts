import "server-only";
import { boundedQuery } from "@/lib/email/queue/runtime-limits";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { continuousNotificationRpc, continuousPushConfigured, dispatchOneContinuousPush } from "./notifications-provider";
import { manualCommunicationDeployment } from "./providers/config";

type Env = Readonly<Record<string,string|undefined>>;
type Deployment = NonNullable<ReturnType<typeof manualCommunicationDeployment>>;
type Dependencies = { rpc?:typeof continuousNotificationRpc; dispatch?:typeof dispatchOneContinuousPush };

export async function continuousPushReady(env:Env = process.env, rpc=continuousNotificationRpc) {
  const deployment=manualCommunicationDeployment(env);
  if (!deployment || !continuousPushConfigured(env)) return false;
  try {
    return await rpc("status",{deploymentId:deployment.hostDeploymentId})===true;
  } catch {
    return false;
  }
}

async function registerDeployment(deployment:Deployment) {
  const {data,error}=await boundedQuery(createAdminClient().rpc("erp_comm_manual_deployment",{
    p_service:deployment.hostServiceId,p_environment:deployment.hostEnvironmentId,p_deployment:deployment.hostDeploymentId,
  }));
  if (error) throw Error("Continuous notification deployment unavailable");
  return data===true;
}

/** Limit each cycle to one projection and four sequential jobs, leaving
 * bounded leases to recover if Railway replaces the process mid-cycle. */
export async function runContinuousNotificationCycle(
  deploymentId:string,env:Env=process.env,deps:Dependencies={}
):Promise<"busy"|"idle"|"held"> {
  const hardEnd=Date.now()+45_000;
  const projected=await (deps.rpc??continuousNotificationRpc)("project",{
    deploymentId,calendar:env.ERP_COMM_PUSH_CALENDAR_ENABLED==="true",
  }).catch(()=>false);
  if (projected===null) return "held";

  for (let index=0;index<4;index++) {
    if (Date.now()+32_000>=hardEnd) return "busy";
    const {state}=await (deps.dispatch??dispatchOneContinuousPush)({deploymentId,hardEnd,env});
    if (state==="idle") {
      if (projected!==true) throw Error("Continuous push projection unavailable");
      return index===0 ? "idle" : "busy";
    }
    if (state==="held" || state==="retry") return "held";
  }
  return "busy";
}

const runtime=globalThis as typeof globalThis & {algtContinuousNotificationWorker?:boolean};

export function startContinuousNotificationWorker(env:Env=process.env):void {
  if (runtime.algtContinuousNotificationWorker || env.NEXT_PHASE==="phase-production-build" || env.NODE_ENV==="test") return;
  const deployment=manualCommunicationDeployment(env);
  if (!deployment || !continuousPushConfigured(env)) return;
  const configuredDeployment=deployment;

  runtime.algtContinuousNotificationWorker=true;
  let registered=false;
  let reportedReady=false;
  let failures=0;
  let lastWarning=0;

  async function poll() {
    let nextDelay=30_000;
    try {
      if (!registered) registered=await registerDeployment(configuredDeployment);
      if (registered) {
        const result=await runContinuousNotificationCycle(configuredDeployment.hostDeploymentId,env);
        if (!reportedReady && result!=="held") {
          reportedReady=true;
          logger.info("Continuous push worker ready");
        }
        nextDelay=result==="busy" ? 1_000 : result==="idle" ? 5_000 : 15_000;
      }
      failures=0;
    } catch {
      nextDelay=Math.min(60_000,5_000*2**Math.min(failures++,4));
      if (Date.now()-lastWarning>=60_000) {
        lastWarning=Date.now();
        logger.warn("Continuous push worker unavailable; pending jobs retained");
      }
    }
    setTimeout(()=>void poll(),nextDelay).unref();
  }
  void poll();
}
