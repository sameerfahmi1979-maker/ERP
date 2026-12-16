import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { continuousPushReady, runContinuousNotificationCycle } from "../continuous-notification-worker";
import { continuousPushConfigured, dispatchOneContinuousPush } from "../notifications-provider";

const jobId="214806d3-94fb-4f66-b529-923eb584bc5e";
const lease="13488f6e-8ea0-49e3-9806-68d444e11832";
const deploymentId="5168bb88-2854-4209-ae36-8073d1734a81";
const {privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
const env={
  ERP_COMM_MANUAL_COST_ENABLED:"true", ERP_COMM_PUSH_WORKER_ENABLED:"true", ERP_COMM_PUSH_ENABLED:"true",
  ERP_COMM_SOS_ENABLED:"true",
  ERP_FCM_PROJECT_ID:"demo-fixture", ERP_FCM_CLIENT_EMAIL:"sender@demo-fixture.iam.gserviceaccount.com",
  ERP_FCM_PRIVATE_KEY:privateKey.export({format:"pem",type:"pkcs8"}).toString(),
  RAILWAY_SERVICE_ID:jobId, RAILWAY_ENVIRONMENT_ID:lease, RAILWAY_DEPLOYMENT_ID:deploymentId,
};

describe("continuous Firebase delivery",()=>{
  it("advertises a Firebase registration only with the exact deployment and DB authorization",async()=>{
    const rpc=vi.fn().mockResolvedValue(true);
    expect(continuousPushConfigured({...env,ERP_FCM_PRIVATE_KEY:"redacted"})).toBe(false);
    expect(await continuousPushReady({...env,ERP_COMM_PUSH_WORKER_ENABLED:"false"},rpc)).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(await continuousPushReady(env,rpc)).toBe(true);
    expect(rpc).toHaveBeenCalledWith("status",{deploymentId});
    expect(await continuousPushReady(env,rpc.mockRejectedValue(new Error("unavailable")))).toBe(false);
  });

  it("rechecks the lease after OAuth and supplies an expiring ID-only SOS message",async()=>{
    const now=Date.now();
    const job={jobId,lease,profileId:"2",sessionId:jobId,control:true,deadlineMs:now+60_000};
    const delivery={token:"opaque".repeat(12),eventId:jobId,accountId:lease,category:"sos",sound:true,vibrate:true};
    const rpc=vi.fn(async(op:string)=>op==="claim"?job:op==="confirm"?delivery:true);
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({access_token:"synthetic-access",token_type:"Bearer"}))
      .mockResolvedValueOnce(Response.json({name:"projects/demo-fixture/messages/1"}));
    expect(await dispatchOneContinuousPush({deploymentId,env,rpc,fetcher,hardEnd:now+45_000})).toEqual({state:"accepted"});
    expect(rpc.mock.calls.map(([op])=>op)).toEqual(["claim","prepare","confirm","finish"]);
    expect(rpc).toHaveBeenCalledWith("confirm",{deploymentId,sos:true,jobId,lease});
    expect(rpc).toHaveBeenLastCalledWith("finish",{deploymentId,sos:true,jobId,lease,outcome:"accepted"});
    expect(fetcher.mock.calls[1][0]).toBe("https://fcm.googleapis.com/v1/projects/demo-fixture/messages:send");
    const {message}=JSON.parse(fetcher.mock.calls[1][1].body);
    expect(message.data).toEqual({eventId:jobId,accountId:lease,category:"sos",sound:"true",vibrate:"true"});
    expect(message.android.restricted_package_name).toBe("net.algt.mobiledms");
    expect(parseInt(message.android.ttl,10)).toBeLessThanOrEqual(53);
  });

  it("settles denied confirmation without issuing the Firebase POST",async()=>{
    const now=Date.now();
    const rpc=vi.fn(async(op:string)=>op==="claim"
      ? {jobId,lease,profileId:"2",sessionId:jobId,control:false,deadlineMs:now+120_000}
      : op==="confirm" ? null : true);
    const fetcher=vi.fn().mockResolvedValue(Response.json({access_token:"synthetic-access",token_type:"Bearer"}));
    expect(await dispatchOneContinuousPush({deploymentId,env,rpc,fetcher,hardEnd:now+45_000})).toEqual({state:"suppressed"});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenLastCalledWith("finish",expect.objectContaining({outcome:"suppressed"}));
  });

  it("drains a bounded batch in sequence and honors the DB pause before a claim",async()=>{
    const rpc=vi.fn().mockResolvedValue(true);
    const dispatch=vi.fn().mockResolvedValue({state:"accepted"});
    expect(await runContinuousNotificationCycle(deploymentId,env,{rpc,dispatch})).toBe("busy");
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(rpc).toHaveBeenCalledWith("project",{deploymentId,calendar:false});
    dispatch.mockClear();
    expect(await runContinuousNotificationCycle(deploymentId,env,{rpc:rpc.mockResolvedValue(null),dispatch})).toBe("held");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("finishes a ready job even if another projection transiently fails",async()=>{
    const rpc=vi.fn().mockRejectedValue(new Error("projection timeout"));
    const dispatch=vi.fn().mockResolvedValueOnce({state:"accepted"}).mockResolvedValue({state:"idle"});
    await expect(runContinuousNotificationCycle(deploymentId,env,{rpc,dispatch})).rejects.toThrow("projection unavailable");
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});
