import { mkdir, readFile, writeFile, unlink, link } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PendingOperation } from "../shared/bridge";

type StoredOperation = PendingOperation & {serverId:string;threadId:string;fingerprint?:string};

/** Persist request identities, not conversation text, attachments or credentials. */
export class SendReceipts {
  private writes:Promise<unknown>=Promise.resolve();
  private active=new Set<string>();
  constructor(private readonly directory:string) {}
  private path(serverId:string,threadId:string) {
    return join(this.directory,createHash("sha256").update(JSON.stringify([serverId,threadId])).digest("hex")+".json");
  }
  private serialize<T>(action:()=>Promise<T>):Promise<T> {
    const next=this.writes.then(action,action);
    this.writes=next.catch(()=>{});
    return next;
  }
  async exclusive<T>(serverId:string,threadId:string,action:()=>Promise<T>):Promise<T> {
    const key=this.path(serverId,threadId);
    if(this.active.has(key))throw new Error("A request is still in progress.");
    this.active.add(key);
    try{return await action();}finally{this.active.delete(key);}
  }
  private async read(serverId:string,threadId:string):Promise<StoredOperation|null> {
    try{
      const raw=JSON.parse(await readFile(this.path(serverId,threadId),"utf8"));
      // The original desktop preview only persisted send IDs.
      const kind=raw.kind??"send";
      if(raw.serverId!==serverId||raw.threadId!==threadId||typeof raw.requestId!=="string"||
         !["send","queue","fork","project","project-creation","schedule-creation","fresh-thread","home-refresh"].includes(kind)||
         (kind==="fresh-thread"&&(!Number.isSafeInteger(raw.sourceRevision)||raw.sourceRevision<0))||
         (raw.deviceId!==undefined&&typeof raw.deviceId!=="string")||
         (raw.fingerprint!==undefined&&!/^[a-f0-9]{64}$/.test(raw.fingerprint)))throw new Error("Invalid pending receipt.");
      return {...raw,kind};
    }catch(error){
      if((error as NodeJS.ErrnoException).code==="ENOENT")return null;
      throw error;
    }
  }
  async pending(serverId:string,threadId:string):Promise<PendingOperation|null>{
    const record=await this.read(serverId,threadId);
    return record?{kind:record.kind,requestId:record.requestId,...(record.deviceId?{deviceId:record.deviceId}:{}),
      ...(record.kind==="fresh-thread"?{sourceRevision:record.sourceRevision}:{})}:null;
  }
  reserve(serverId:string,threadId:string,record:PendingOperation,payload?:unknown,allowReplay=false):Promise<boolean>{
    return this.serialize(async()=>{
      const fingerprint=payload===undefined?undefined:createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const existing=await this.read(serverId,threadId);
      if(existing){
        if(allowReplay&&existing.kind===record.kind&&existing.requestId===record.requestId&&existing.deviceId===record.deviceId&&existing.fingerprint===fingerprint)return false;
        throw new Error("A request is pending. Reconcile the original request first.");
      }
      await mkdir(this.directory,{recursive:true,mode:0o700});
      const target=this.path(serverId,threadId);
      const temporary=target+"."+randomUUID()+".tmp";
      try{
        await writeFile(temporary,JSON.stringify({...record,serverId,threadId,...(fingerprint?{fingerprint}:{})}),{flag:"wx",mode:0o600});
        await link(temporary,target);
      }finally{await unlink(temporary).catch(()=>{});}
      return true;
    });
  }
  finish(serverId:string,threadId:string,record:PendingOperation){
    return this.serialize(async()=>{
      const current=await this.read(serverId,threadId);
      if(current?.requestId===record.requestId&&current.kind===record.kind&&(!current.deviceId||current.deviceId===record.deviceId))await unlink(this.path(serverId,threadId));
    });
  }
}
