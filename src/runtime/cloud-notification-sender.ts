import {createHash} from "node:crypto";
import {lstatSync,readFileSync} from "node:fs";
import path from "node:path";
import type {CloudOutboxRepository} from "../storage/cloud-outbox-repository.js";

const EVENTS=new Set(["approval.requested","question.requested","turn.completed","turn.failed","automation.completed","automation.failed","task.completed","task.failed",
  "turn.interrupted","automation.stopped","queue.paused","goal.completed","goal.stopped","host.started","host.restart_completed","host.restart_failed","host.update_completed","host.update_failed","backend.unavailable","usage.low","usage.exhausted","usage.recovered"]);
type Enrollment={origin:string;token:string;scopeHash:string;accountId?:string};
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
const unsafeLabel=/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;
export function normalizeNotificationLabel(value:string|null):string|undefined{
  if(typeof value!=="string")return undefined;
  const encoder=new TextEncoder();
  let result="",count=0,bytes=0;
  for(const char of value.replace(unsafeLabel," ").replace(/\s+/gu," ").trim()){
    const size=encoder.encode(char).length;
    if(count>=80||bytes+size>240)break;
    result+=char;count++;bytes+=size;
  }
  return result.trim()||undefined;
}

/** A private, explicitly provisioned Host credential, separate from local API
 * and backend credentials. Never read a secret from argv or forward it to children. */
export function readCloudEnrollment(nexusHome:string):Enrollment|null {
  try {
    const filename=path.join(nexusHome,"cloud-sender.json");
    const stat=lstatSync(filename);
    if(!stat.isFile()||(stat.mode&0o077)!==0||stat.size>2048)return null;
    if(typeof process.getuid==="function"&&stat.uid!==process.getuid())return null;
    const data=JSON.parse(readFileSync(filename,"utf8"));
    if(typeof data.origin!=="string"||typeof data.token!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(data.token))return null;
    const url=new URL(data.origin);
    if(url.protocol!=="https:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash)return null;
    return {origin:url.origin,token:data.token,scopeHash:hash(url.origin+"\0"+data.token),...(typeof data.accountId==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(data.accountId)?{accountId:data.accountId}:{})};
  }catch{return null;}
}

/** Local polling only; empty outbox makes zero network requests. Bounded work,
 * stable keys and retry intervals isolate delivery from execution outcomes. */
export class CloudNotificationSender {
  private timer:NodeJS.Timeout|null=null;
  private controller:AbortController|null=null;
  private pending:Promise<void>|null=null;
  private blockedUntil=0;
  private running=false;
  private stopped=false;
  constructor(private readonly outbox:CloudOutboxRepository,private readonly enrollment:Enrollment|null,
    private readonly fetcher:(url:string,init:RequestInit)=>Promise<Response>=fetch,
    private readonly now:()=>number=Date.now) {}
  start():void {
    if(this.running)return;
    this.stopped=false;
    this.outbox.configure(this.enrollment?.scopeHash??null);
    if(!this.enrollment)return;
    this.running=true;
    const tick=()=>{if(!this.pending&&this.running){
      this.pending=this.flush().catch(()=>{/* Delivery must not interrupt Core. */}).finally(()=>{this.pending=null;});
    }};
    tick();
    this.timer=setInterval(tick,5000);
    this.timer.unref();
  }
  async stop():Promise<void>{
    this.running=false;
    this.stopped=true;
    if(this.timer)clearInterval(this.timer);
    this.timer=null;
    this.controller?.abort();
    await this.pending;
  }
  async flush():Promise<void>{
    const e=this.enrollment;
    if(this.stopped||!e||this.now()<this.blockedUntil)return;
    for(let n=0;n<10&&!this.stopped;n++){
      const now=this.now(),event=this.outbox.next(e.scopeHash,now);
      if(!event)return;
      if(!EVENTS.has(event.eventType)||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.targetId)||
        !Number.isSafeInteger(event.occurredAt)||event.occurredAt>now+300_000){
        this.outbox.remove(e.scopeHash,event.seq);continue;
      }
      const context=this.outbox.includesContext(e.scopeHash)?Object.fromEntries(
        (["projectName","threadName","automationName"] as const).flatMap(key=>{
          const value=normalizeNotificationLabel(event[key]);
          return value?[[key,value]]:[];
        })
      ):null;
      const controller=new AbortController();
      this.controller=controller;
      const timeout=setTimeout(()=>controller.abort(),8000);
      let status=0;
      try{
        const response=await this.fetcher(e.origin+"/v1/events",{method:"POST",headers:{
          Authorization:"Bearer "+e.token,"Content-Type":"application/json"
        },redirect:"error",credentials:"omit",signal:controller.signal,body:JSON.stringify({
          eventKey:hash(event.identity),eventType:event.eventType,targetId:event.targetId,occurredAt:event.occurredAt,
          ...(event.threadId&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.threadId)?{threadId:event.threadId}:{}),
          ...(context&&Object.keys(context).length?{context}:{})
        })});
        status=response.status;
        await response.body?.cancel().catch(()=>undefined);
      }catch{/* Network errors are retried with the same event key. */}
      finally{clearTimeout(timeout);this.controller=null;}
      if(controller.signal.aborted&&!this.running)return;
      if(status===200||status===201||[400,409,413,415].includes(status)){
        this.outbox.remove(e.scopeHash,event.seq);
        continue;
      }
      if(status===401||status===403){
        // Never continuously retry an invalid or expired enrollment. Keep a
        // bounded backlog for a temporary entitlement failure.
        this.blockedUntil=now+60*60_000;
        return;
      }
      const delay=status===429?15*60_000:Math.min(15*60_000,30_000*2**event.attempts);
      this.outbox.retry(e.scopeHash,event.seq,now+delay);
      this.blockedUntil=now+delay;
      return;
    }
  }
}
