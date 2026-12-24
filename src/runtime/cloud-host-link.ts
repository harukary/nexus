import {randomUUID,createHash} from "node:crypto";
import {mkdirSync,writeFileSync,renameSync,rmSync} from "node:fs";
import path from "node:path";
import type {CloudOutboxRepository} from "../storage/cloud-outbox-repository.js";
import {CloudNotificationSender,readCloudEnrollment} from "./cloud-notification-sender.js";

export class CloudLinkError extends Error {
  constructor(readonly status:number,readonly code:string){super(code);}
}
export function cloudOrigin(value:string):string|null {
  try{
    const url=new URL(value);
    return url.protocol==="https:"&&!url.username&&!url.password&&url.pathname==="/"&&!url.search&&!url.hash?url.origin:null;
  }catch{return null;}
}
type Linked={origin:string;accountId:string;token:string;scopeHash:string};
export class CloudHostLink {
  private readonly origin:string|null;
  private linked:Linked|null=null;
  private sender:CloudNotificationSender|null=null;
  private changing=false;
  private stopped=false;
  constructor(private readonly home:string,private readonly outbox:CloudOutboxRepository,
    private readonly serverId:string,configuredOrigin:string,
    private readonly fetcher:(url:string,init:RequestInit)=>Promise<Response>=fetch){
    this.origin=cloudOrigin(configuredOrigin);
  }
  start(){
    const saved=readCloudEnrollment(this.home);
    this.linked=saved&&saved.accountId&&saved.origin===this.origin?{...saved,accountId:saved.accountId}:null;
    this.startSender();
  }
  private startSender(){
    if(this.stopped)return;
    this.sender=new CloudNotificationSender(this.outbox,this.linked,this.fetcher);
    this.sender.start();
  }
  status(){
    return {configured:this.origin!==null,origin:this.origin,serverId:this.serverId,accountId:this.linked?.accountId??null,
      includeNotificationContext:this.linked?this.outbox.includesContext(this.linked.scopeHash):false};
  }
  async link(input:{ticket:string;accountId:string;origin:string}){
    if(!this.origin||input.origin!==this.origin)throw new CloudLinkError(409,"cloud_origin_not_configured");
    if(this.stopped||this.changing)throw new CloudLinkError(409,"cloud_link_busy");
    if(this.linked&&this.linked.accountId!==input.accountId)throw new CloudLinkError(409,"cloud_account_conflict");
    this.changing=true;
    try{
      let result:unknown;
      try{
        const response=await this.fetcher(this.origin+"/v1/hosts/claim",{
          method:"POST",headers:{"Content-Type":"application/json"},redirect:"error",
          credentials:"omit",signal:AbortSignal.timeout(10_000),
          body:JSON.stringify({ticket:input.ticket,serverId:this.serverId})
        });
        if(!response.ok||response.redirected){await response.body?.cancel();throw new Error("claim_failed");}
        result=await response.json();
      }catch{throw new CloudLinkError(502,"cloud_claim_failed");}
      if(!result||typeof result!=="object")throw new CloudLinkError(502,"invalid_cloud_claim");
      const value=result as Record<string,unknown>;
      if(value.serverId!==this.serverId||value.accountId!==input.accountId||
        typeof value.senderToken!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(value.senderToken))
        throw new CloudLinkError(502,"invalid_cloud_claim");
      if(this.stopped)throw new CloudLinkError(409,"cloud_link_busy");
      const next={origin:this.origin,accountId:input.accountId,token:value.senderToken,
        scopeHash:createHash("sha256").update(this.origin+"\0"+value.senderToken).digest("hex")};
      const previous=this.linked;
      await this.sender?.stop();
      if(this.stopped)throw new CloudLinkError(409,"cloud_link_busy");
      const temporary=path.join(this.home,".cloud-sender-"+randomUUID()+".tmp");
      try{
        mkdirSync(this.home,{recursive:true,mode:0o700});
        writeFileSync(temporary,JSON.stringify({origin:next.origin,accountId:next.accountId,token:next.token}),{mode:0o600,flag:"wx"});
        renameSync(temporary,path.join(this.home,"cloud-sender.json"));
        this.linked=next;
        this.startSender();
      }catch{
        rmSync(temporary,{force:true});
        this.linked=previous;
        this.startSender();
        throw new CloudLinkError(503,"cloud_link_store_failed");
      }
      return this.status();
    }finally{this.changing=false;}
  }
  async setNotificationContext(accountId:string,enabled:boolean){
    if(this.stopped||this.changing)throw new CloudLinkError(409,"cloud_link_busy");
    const linked=this.linked;
    if(!linked||linked.accountId!==accountId)throw new CloudLinkError(409,"cloud_account_conflict");
    if(this.outbox.includesContext(linked.scopeHash)===enabled)return this.status();
    this.changing=true;
    try{
      await this.sender?.stop();
      if(this.stopped)throw new CloudLinkError(409,"cloud_link_busy");
      try{this.outbox.setContext(linked.scopeHash,enabled);}
      catch{throw new CloudLinkError(503,"cloud_context_store_failed");}
      finally{this.startSender();}
      return this.status();
    }finally{this.changing=false;}
  }
  async unlink(accountId:string){
    if(this.stopped||this.changing)throw new CloudLinkError(409,"cloud_link_busy");
    if(this.linked&&this.linked.accountId!==accountId)throw new CloudLinkError(409,"cloud_account_conflict");
    if(!this.linked)return this.status();
    this.changing=true;
    try{
      await this.sender?.stop();
      try{
        rmSync(path.join(this.home,"cloud-sender.json"),{force:true});
        this.linked=null;
      }catch{throw new CloudLinkError(503,"cloud_link_store_failed");}
      finally{this.startSender();}
      return this.status();
    }finally{this.changing=false;}
  }
  async stop(){
    this.stopped=true;
    await this.sender?.stop();
  }
}
