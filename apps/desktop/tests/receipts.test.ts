import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SendReceipts } from "../src/main/send-receipts";
import { canonicalOrigin, CredentialStorageError, HostRegistry } from "../src/main/hosts";
import { invokeOperation, operations } from "../src/main/operations";
import { NexusApiClient } from "@nexus/client/client";

describe("desktop trust and receipt boundaries", () => {
  it("allows Bot renames through the bridge and rejects invalid names", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ bot: { name: "Nova" } }));
    const client = new NexusApiClient({ origin: "https://example.com", fetchImpl });
    const api = operations(client, "host", "device", new SendReceipts(tmpdir()));
    const patch = { expectedRevision: 2, name: "Nova" };
    await expect(api.updateBot("bot", patch)).resolves.toMatchObject({ bot: { name: "Nova" } });
    expect(fetchImpl).toHaveBeenCalledWith("https://example.com/api/bots/bot",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify(patch) }));
    for (const name of ["   ", "a".repeat(81)]) {
      expect(() => api.updateBot("bot", { ...patch, name })).toThrow("Invalid request argument");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(
      api.updateBot("bot", { expectedRevision: 2, homeToolProfile: { profile: "orchestrator", mcp: { allow: ["docs"] } } })
    ).resolves.toMatchObject({ bot: { name: "Nova" } });
    await expect(api.updateBot("bot", { expectedRevision: 2, homeToolProfile: null })).resolves.toMatchObject({ bot: { name: "Nova" } });
    expect(() => api.updateBot("bot", { expectedRevision: 2, homeToolProfile: { profile: "invalid" } as never })).toThrow("Invalid home tool profile.");
    expect(() => api.updateBot("bot", { expectedRevision: 2, homeToolProfile: { profile: "orchestrator", mcp: { allow: ["   "] } } })).toThrow("Invalid request argument");
  });

  it("permits HTTPS and loopback HTTP origins but rejects paths and credentials", () => {
    expect(canonicalOrigin("http://127.0.0.1:18889")).toBe("http://127.0.0.1:18889");
    expect(canonicalOrigin("https://example.com")).toBe("https://example.com");
    for (const value of ["http://192.168.0.1", "https://example.com/path", "https://u:p@example.com", "https://example.com?token=x"]) {
      expect(() => canonicalOrigin(value)).toThrow();
    }
  });
  it("does not transmit the saved device credential to an unexpected server identity",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"nexus-host-identity-"));
    const requests:Array<{url:string;authenticated:boolean}>=[];
    const http=createServer((req,res)=>{
      requests.push({url:req.url??"",authenticated:!!req.headers.authorization});
      res.setHeader("content-type","application/json");res.end(JSON.stringify({serverId:"different-host"}));
    });
    try{
      await new Promise<void>(resolve=>http.listen(0,"127.0.0.1",resolve));
      const address=http.address();
      if(!address||typeof address==="string")throw new Error("No test listener");
      const profile={serverId:"registered-host",origin:"http://127.0.0.1:"+address.port,deviceId:"device",name:"fixture"};
      const credential=Buffer.from(JSON.stringify({...profile,token:"fixture-credential"})).toString("base64");
      const path=join(dir,"hosts.json");
      await writeFile(path,JSON.stringify([{...profile,credential}]));
      const registry=new HostRegistry(path,{available:async()=>true,encrypt:async text=>Buffer.from(text),decrypt:async bytes=>bytes.toString()});
      await registry.load();
      expect((await registry.check(profile.serverId)).state).toBe("incompatible");
      expect(requests).toEqual([{url:"/api/devices/server-identity",authenticated:false}]);
    }finally{await new Promise<void>(resolve=>http.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
  });
  it("bounds a stalled OS credential check before pairing and ignores a late result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-credential-check-"));
    const path = join(dir, "hosts.json");
    let release!: (available: boolean) => void;
    const available = new Promise<boolean>(resolve => { release = resolve; });
    const registry = new HostRegistry(path, {
      available: () => available, encrypt: async () => { throw new Error("Unexpected encryption"); },
      decrypt: async () => { throw new Error("Unexpected decryption"); }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    vi.useFakeTimers();
    try {
      const payload = JSON.stringify({v:1,type:"nexus-pair",serverId:"fixture",origin:"https://example.invalid",code:"fixture-code"});
      const rejected = expect(registry.pair(payload,"Fixture")).rejects.toBeInstanceOf(CredentialStorageError);
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      release(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(registry.list()).toEqual([]);
      await expect(readFile(path)).rejects.toMatchObject({code:"ENOENT"});
    } finally { vi.useRealTimers(); fetchSpy.mockRestore(); await rm(dir,{recursive:true,force:true}); }
  });
  it("revokes an unpersisted pairing if native encryption stalls",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"nexus-credential-encrypt-"));
    const path=join(dir,"hosts.json");
    let began!:()=>void,release!:(bytes:Buffer)=>void;
    const encrypting=new Promise<void>(resolve=>{began=resolve;});
    const encrypted=new Promise<Buffer>(resolve=>{release=resolve;});
    const calls:string[]=[];
    const http=createServer((req,res)=>{
      calls.push(req.method+" "+req.url);
      res.setHeader("content-type","application/json");
      if(req.url==="/api/devices/server-identity")res.end(JSON.stringify({serverId:"fixture"}));
      else if(req.url==="/api/devices/pair")res.end(JSON.stringify({serverId:"fixture",deviceId:"device",token:"fixture-token"}));
      else if(req.url==="/api/client/info"&&req.headers.authorization==="Bearer fixture-token")res.end(JSON.stringify({serverId:"fixture",apiVersion:"1",actor:{kind:"device",deviceId:"device"}}));
      else if(req.method==="DELETE"&&req.url==="/api/devices/me"&&req.headers.authorization==="Bearer fixture-token")res.end(JSON.stringify({status:"revoked",deviceId:"device"}));
      else {res.statusCode=400;res.end("{}");}
    });
    try{
      await new Promise<void>(resolve=>http.listen(0,"127.0.0.1",resolve));
      const address=http.address();
      if(!address||typeof address==="string")throw new Error("No test listener");
      const registry=new HostRegistry(path,{available:async()=>true,encrypt:()=>{began();return encrypted;},decrypt:async()=>{throw new Error("Unexpected decryption");}});
      const payload=JSON.stringify({v:1,type:"nexus-pair",serverId:"fixture",origin:"http://127.0.0.1:"+address.port,code:"fixture-code"});
      vi.useFakeTimers();
      const rejected=expect(registry.pair(payload,"Fixture")).rejects.toBeInstanceOf(CredentialStorageError);
      await encrypting;
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      release(Buffer.from("late-encryption-result"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(["GET /api/devices/server-identity","POST /api/devices/pair","GET /api/devices/server-identity","GET /api/client/info","DELETE /api/devices/me"]);
      expect(registry.list()).toEqual([]);
      await expect(readFile(path)).rejects.toMatchObject({code:"ENOENT"});
    }finally{vi.useRealTimers();await new Promise<void>(resolve=>http.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
  });
  it("returns a locked host without modifying saved credentials when native decryption stalls",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"nexus-credential-decrypt-"));
    const path=join(dir,"hosts.json");
    const original=JSON.stringify([{serverId:"fixture",origin:"http://127.0.0.1:18889",deviceId:"device",name:"Fixture",credential:"Zml4dHVyZQ=="}]);
    await writeFile(path,original);
    const registry=new HostRegistry(path,{available:async()=>true,encrypt:async()=>{throw new Error("Unexpected encryption");},decrypt:()=>new Promise<string>(()=>{})});
    await registry.load();
    vi.useFakeTimers();
    try{
      const pending=registry.check("fixture");
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await pending).state).toBe("locked");
      expect(registry.list()).toMatchObject([{serverId:"fixture",state:"locked"}]);
      expect(await readFile(path,"utf8")).toBe(original);
    }finally{vi.useRealTimers();await rm(dir,{recursive:true,force:true});}
  });
  it("persists and isolates pending requests across host/thread and process restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-receipts-"));
    try {
      const store = new SendReceipts(dir);
      const first={kind:"queue",requestId:"first",deviceId:"device"} as const;
      const second={kind:"fork",requestId:"second",deviceId:"device"} as const;
      const payload={text:"original"};
      await store.reserve("a","thread",first,payload);
      await expect(store.reserve("a","thread",second)).rejects.toThrow();
      await store.reserve("b","thread",second);
      const restored=new SendReceipts(dir);
      expect(await restored.pending("a","thread")).toEqual(first);
      expect(await restored.reserve("a","thread",first,payload,true)).toBe(false);
      await expect(restored.reserve("a","thread",first,{text:"changed"},true)).rejects.toThrow();
      await expect(restored.reserve("a","thread",{...first,deviceId:"other"},payload,true)).rejects.toThrow();
      await restored.finish("a","thread",{...first,kind:"send"});
      expect(await restored.pending("a","thread")).toEqual(first);
      await Promise.all([restored.finish("a","thread",first),restored.finish("a","thread",first)]);
      expect(await restored.pending("a","thread")).toBeNull();
      expect(await restored.pending("b","thread")).toEqual(second);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("keeps the durable receipt across uncertainty, missing or mismatched status, and another device",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"nexus-send-contract-"));
    try{
      const requests:string[]=[];
      const responses=[
        Response.json({error:"backend_unavailable_or_state_uncertain"},{status:503}),
        Response.json({error:"send_request_not_found"},{status:404}),
        Response.json({conversationId:"other",clientRequestId:"request",status:"accepted",abandoned:false}),
        Response.json({conversationId:"thread",clientRequestId:"request",status:"accepted",abandoned:false})
      ];
      const client=new NexusApiClient({origin:"https://example.com",fetchImpl:async(_url,options)=>{
        requests.push(options?.method??"GET");
        return responses.shift()!;
      }});
      const receipts=new SendReceipts(dir),api=operations(client,"host","device",receipts);
      await expect(api.sendMessage("thread","request",{text:"original",fileRefs:[],artifactIds:[]},"send")).rejects.toThrow();
      await expect(api.getSendRequest("thread","request")).rejects.toMatchObject({kind:"not_found"});
      await expect(operations(client,"host","other-device",receipts).getSendRequest("thread","request")).rejects.toThrow("original request identity");
      await expect(api.getSendRequest("thread","request")).rejects.toMatchObject({kind:"uncertain"});
      expect(await receipts.pending("host","thread")).toMatchObject({requestId:"request",deviceId:"device"});
      await expect(api.getSendRequest("thread","request")).resolves.toMatchObject({status:"accepted"});
      expect(await receipts.pending("host","thread")).toBeNull();
      expect(requests).toEqual(["POST","GET","GET","GET"]);
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  it("retries the exact fresh Thread creation after transport uncertainty and desktop restart",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"nexus-fresh-thread-"));
    try{
      const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json({conversation:{conversationId:"child"},sourceArchived:false,requestId:"fresh"}));
      fetchImpl.mockRejectedValueOnce(new Error("response lost"));
      const client=new NexusApiClient({origin:"https://example.com",fetchImpl});
      const api=operations(client,"host","device",new SendReceipts(dir));
      await expect(api.createFreshThread("thread",3,"fresh")).rejects.toThrow();
      const receipts=new SendReceipts(dir),restored=operations(client,"host","device",receipts);
      expect(await receipts.pending("host","thread")).toMatchObject({kind:"fresh-thread",requestId:"fresh",sourceRevision:3,deviceId:"device"});
      await expect(restored.createFreshThread("thread",4,"fresh")).rejects.toThrow();
      await expect(operations(client,"host","other",receipts).createFreshThread("thread",3,"fresh")).rejects.toThrow();
      await expect(restored.createFreshThread("thread",3,"fresh")).resolves.toMatchObject({conversation:{conversationId:"child"},sourceArchived:false});
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(fetchImpl.mock.calls[1]?.[1]?.body);
      expect(await receipts.pending("host","thread")).toBeNull();
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  it("retries a Home refresh against the original Home after desktop restart",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"nexus-home-refresh-"));
    try{
      const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json({homeConversationId:"current"}));
      fetchImpl.mockRejectedValueOnce(new Error("response lost"));
      const client=new NexusApiClient({origin:"https://example.com",fetchImpl});
      const api=operations(client,"host","device",new SendReceipts(dir));
      await expect(api.refreshBotHome("bot","original","refresh")).rejects.toThrow();
      const receipts=new SendReceipts(dir),restored=operations(client,"host","device",receipts);
      expect(await receipts.pending("host","original")).toEqual({kind:"home-refresh",requestId:"refresh",deviceId:"device"});
      await expect(restored.refreshBotHome("other","original","refresh")).rejects.toThrow("original request");
      await expect(restored.refreshBotHome("bot","original","refresh")).resolves.toEqual({homeConversationId:"current"});
      expect(fetchImpl.mock.calls.map(([url,init])=>[new URL(String(url)).pathname,JSON.parse(String(init?.body))])).toEqual([
        ["/api/bots/bot/reset-home",{expectedHomeConversationId:"original"}],
        ["/api/bots/bot/reset-home",{expectedHomeConversationId:"original"}]
      ]);
      expect(await receipts.pending("host","original")).toBeNull();
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  it("does not expose arbitrary API operations or inherited object members", () => {
    const client = new NexusApiClient({ origin: "https://example.com" });
    const receipts = new SendReceipts("/unused");
    for (const method of ["request", "revokeSelf", "constructor", "__proto__", "toString"]) {
      expect(() => invokeOperation(client, "host", "device", receipts, method, [])).toThrow("Operation not allowed");
    }
  });
});
