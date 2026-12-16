import { afterEach,expect,it,vi } from "vitest";
import { boundedChatStorage } from "../media-storage";

afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

it("cancels a real Storage SDK transfer through the scoped service fetch transport",async()=>{
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL","https://isolated-erp.invalid");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY","synthetic-service-key");
  const controller=new AbortController();
  let requestStarted!:()=>void;
  const started=new Promise<void>(resolve=>{requestStarted=resolve;});
  const transport=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const req=new Request(input,init);
    expect(new URL(req.url).pathname).toBe("/storage/v1/object/erp-chat-media/4f72799f-f838-4033-a3cc-95f55d8619f9");
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("error");
    expect(req.headers.get("x-upsert")).toBe("false");
    requestStarted();
    return new Promise<Response>((_,reject)=>req.signal.addEventListener("abort",()=>reject(req.signal.reason),{once:true}));
  });
  vi.stubGlobal("fetch",transport);
  const transfer=boundedChatStorage(controller.signal).from("erp-chat-media").upload("4f72799f-f838-4033-a3cc-95f55d8619f9",new Uint8Array([1,2]),{upsert:false});
  await started;controller.abort();
  const result=await transfer;
  expect(result.error).toBeTruthy();
  expect(result.data).toBeNull();
  expect(transport).toHaveBeenCalledTimes(1);
});

it("downloads the exact private object once through the abortable Storage SDK",async()=>{
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL","https://isolated-erp.invalid");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY","synthetic-service-key");
  const path="4f72799f-f838-4033-a3cc-95f55d8619f9.wav";
  const transport=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const req=new Request(input,init);
    expect(new URL(req.url).pathname).toBe("/storage/v1/object/erp-ptt-recordings/"+path);
    expect(req.method).toBe("GET");
    expect(req.redirect).toBe("error");
    expect(req.cache).toBe("no-store");
    return new Response(new Uint8Array([1,2]));
  });
  vi.stubGlobal("fetch",transport);
  const signal=AbortSignal.timeout(30000);
  const storage=boundedChatStorage(signal).from("erp-ptt-recordings");
  const result=await storage.download(path,{}, {cache:"no-store"}).asStream();
  expect(result.error).toBeNull();
  expect(new Uint8Array(await new Response(result.data).arrayBuffer())).toEqual(new Uint8Array([1,2]));
  expect(transport).toHaveBeenCalledTimes(1);
});

it("checks the absolute cutoff again at SDK dispatch",async()=>{
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL","https://isolated-erp.invalid");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY","synthetic-service-key");
  const transport=vi.fn();
  vi.stubGlobal("fetch",transport);
  const deadline=Date.now()+30000;
  const storage=boundedChatStorage(deadline).from("erp-chat-media");
  const clock=vi.spyOn(Date,"now").mockReturnValue(deadline);
  try {
    const result=await storage.download("4f72799f-f838-4033-a3cc-95f55d8619f9").asStream();
    expect(result.error).toBeTruthy();
    expect(transport).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
});
