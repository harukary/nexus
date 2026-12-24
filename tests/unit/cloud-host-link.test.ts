import {describe,it,expect,vi} from "vitest";
import {mkdtempSync,rmSync,statSync,existsSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {applyTestMigrations} from "../helpers/migrations.js";
import {CloudHostLink} from "../../src/runtime/cloud-host-link.js";
import {readCloudEnrollment} from "../../src/runtime/cloud-notification-sender.js";
import {isMobileOperatorRouteAllowed} from "../../src/server/http/device-auth.js";
const origin="https://cloud.example.test";
const token="s".repeat(43),ticket="t".repeat(43);
const accountId="account-a",serverId="srv-a";
function setup(configuredOrigin=origin){
  const home=mkdtempSync(path.join(os.tmpdir(),"nexus-cloud-host-"));
  const store=new SqliteStore(":memory:");applyTestMigrations(store);
  const fetcher=vi.fn<(url:string,init:RequestInit)=>Promise<Response>>()
    .mockImplementation(async()=>Response.json({accountId,serverId,senderToken:token},{status:201}));
  const link=new CloudHostLink(home,store.cloudOutbox,serverId,configuredOrigin,fetcher);
  link.start();
  const dispose=async()=>{await link.stop();store.close();rmSync(home,{recursive:true,force:true});};
  return {home,store,fetcher,link,dispose};
}
describe("paired Host cloud enrollment",()=>{
  it("requires an explicitly configured matching HTTPS origin and sends no local credentials",async()=>{
    const f=setup();
    try{
      expect(f.link.status()).toEqual({configured:true,origin,serverId,accountId:null,includeNotificationContext:false});
      await expect(f.link.link({ticket,accountId,origin:"https://untrusted.example.test"})).rejects.toMatchObject({status:409});
      expect(f.fetcher).not.toHaveBeenCalled();
      const status=await f.link.link({ticket,accountId,origin});
      expect(status).toEqual({configured:true,origin,serverId,accountId,includeNotificationContext:false});
      expect(f.fetcher).toHaveBeenCalledExactlyOnceWith(origin+"/v1/hosts/claim",expect.objectContaining({
        method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},body:JSON.stringify({ticket,serverId})
      }));
      expect(readCloudEnrollment(f.home)).toMatchObject({origin,token,accountId});
      expect(statSync(path.join(f.home,"cloud-sender.json")).mode&0o777).toBe(0o600);
      expect(JSON.stringify(status)).not.toContain(token);
    }finally{await f.dispose();}
  });
  it("does not replace another account or accept a claim for the wrong Host or account",async()=>{
    const f=setup();
    try{
      f.fetcher.mockResolvedValueOnce(Response.json({accountId:"other",serverId,senderToken:token}));
      await expect(f.link.link({ticket,accountId,origin})).rejects.toMatchObject({code:"invalid_cloud_claim"});
      expect(readCloudEnrollment(f.home)).toBeNull();
      await f.link.link({ticket,accountId,origin});
      await expect(f.link.link({ticket,accountId:"other",origin})).rejects.toMatchObject({code:"cloud_account_conflict"});
      await expect(f.link.unlink("other")).rejects.toMatchObject({code:"cloud_account_conflict"});
      expect(readCloudEnrollment(f.home)?.accountId).toBe(accountId);
    }finally{await f.dispose();}
  });
  it("restores enrollment, clears the credential on unlink and does not require daemon restart",async()=>{
    const f=setup();
    let reopened:CloudHostLink|undefined;
    try{
      await f.link.link({ticket,accountId,origin});await f.link.stop();
      reopened=new CloudHostLink(f.home,f.store.cloudOutbox,serverId,origin,f.fetcher);
      reopened.start();expect(reopened.status().accountId).toBe(accountId);
      await reopened.unlink(accountId);
      expect(reopened.status().accountId).toBeNull();
      expect(existsSync(path.join(f.home,"cloud-sender.json"))).toBe(false);
    }finally{await reopened?.stop();await f.dispose();}
  });
  it("persists consent for the same enrollment, resets it on unlink, and rejects a different account",async()=>{
    const f=setup();let reopened:CloudHostLink|undefined;
    try{
      await expect(f.link.setNotificationContext(accountId,true)).rejects.toMatchObject({code:"cloud_account_conflict"});
      await f.link.link({ticket,accountId,origin});
      expect(f.link.status().includeNotificationContext).toBe(false);
      await expect(f.link.setNotificationContext("other",true)).rejects.toMatchObject({code:"cloud_account_conflict"});
      expect((await f.link.setNotificationContext(accountId,true)).includeNotificationContext).toBe(true);
      await f.link.stop();
      reopened=new CloudHostLink(f.home,f.store.cloudOutbox,serverId,origin,f.fetcher);
      reopened.start();
      expect(reopened.status().includeNotificationContext).toBe(true);
      expect((await reopened.setNotificationContext(accountId,false)).includeNotificationContext).toBe(false);
      await reopened.setNotificationContext(accountId,true);
      await reopened.unlink(accountId);
      expect((await reopened.link({ticket,accountId,origin})).includeNotificationContext).toBe(false);
    }finally{await reopened?.stop();await f.dispose();}
  });
  it("aborts an in-flight detailed send before confirming opt-out and retries only minimal data",async()=>{
    const f=setup();let reopened:CloudHostLink|undefined;
    try{
      await f.link.link({ticket,accountId,origin});
      await f.link.setNotificationContext(accountId,true);
      const scope=readCloudEnrollment(f.home)!.scopeHash;
      f.store.migrate("INSERT INTO cloud_notification_outbox(event_identity,event_type,target_id,occurred_at,thread_name) VALUES('event-1','turn.completed','thread',CAST(unixepoch('subsec')*1000 AS INTEGER),'Sample title')");
      await f.link.stop();
      const sent:Record<string,unknown>[]=[];
      let started!:()=>void;
      const startedSend=new Promise<void>(resolve=>{started=resolve;});
      const fetcher=vi.fn<(url:string,init:RequestInit)=>Promise<Response>>().mockImplementation(async(_url,init)=>{
        sent.push(JSON.parse(String(init.body)));
        if(sent.length===1)return new Promise<Response>((_resolve,reject)=>{
          init.signal?.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});
          started();
        });
        return new Response(null,{status:200});
      });
      reopened=new CloudHostLink(f.home,f.store.cloudOutbox,serverId,origin,fetcher);
      reopened.start();await startedSend;
      expect(sent[0]?.context).toEqual({threadName:"Sample title"});
      expect((await reopened.setNotificationContext(accountId,false)).includeNotificationContext).toBe(false);
      await vi.waitFor(()=>expect(sent).toHaveLength(2));
      expect(sent[1]).not.toHaveProperty("context");
      expect(sent[1]?.eventKey).toBe(sent[0]?.eventKey);
      expect(f.store.cloudOutbox.includesContext(scope)).toBe(false);
    }finally{await reopened?.stop();await f.dispose();}
  });
  it("disables unconfigured enrollment and restricts the new exact routes",async()=>{
    const f=setup("");
    try{
      expect(f.link.status().configured).toBe(false);
      await expect(f.link.link({ticket,accountId,origin})).rejects.toMatchObject({code:"cloud_origin_not_configured"});
      expect(f.fetcher).not.toHaveBeenCalled();
      for(const method of ["GET","POST","PATCH","DELETE"])expect(isMobileOperatorRouteAllowed(method,"/api/system/host/cloud-notifications")).toBe(true);
      expect(isMobileOperatorRouteAllowed("POST","/api/system/host/cloud-notifications/arbitrary")).toBe(false);
    }finally{await f.dispose();}
  });
});
