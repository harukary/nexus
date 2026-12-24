import {randomUUID} from "node:crypto";

export type HookAccessStatus={status:"locked"}|{status:"pending"|"granted";requestId:string;expiresAt:string};
type AccessEntry={requestId:string;deviceId:string;deviceName:string;scopeKey:string;location:{projectId:string;rootId:string}|null;status:"pending"|"granted";expiresAt:number};

/** Host-local, non-persistent capability. Does not alter the pairing role or authorize any other route. */
export class HookManagementAccess {
  private entries=new Map<string,AccessEntry>();
  constructor(private readonly now:()=>number=Date.now,private readonly ttlMs=5*60*1000){}
  private prune(){for(const [id,entry] of this.entries)if(entry.expiresAt<=this.now())this.entries.delete(id);}
  private find(deviceId:string,scopeKey:string){this.prune();return [...this.entries.values()].find(row=>row.deviceId===deviceId&&row.scopeKey===scopeKey);}
  private dto(entry:AccessEntry|undefined):HookAccessStatus{
    return entry?{status:entry.status,requestId:entry.requestId,expiresAt:new Date(entry.expiresAt).toISOString()}:{status:"locked"};
  }
  status(deviceId:string,scopeKey:string){return this.dto(this.find(deviceId,scopeKey));}
  request(input:Pick<AccessEntry,"deviceId"|"deviceName"|"scopeKey"|"location">){
    const existing=this.find(input.deviceId,input.scopeKey);
    if(existing)return this.dto(existing);
    if(this.entries.size>=64||[...this.entries.values()].filter(row=>row.deviceId===input.deviceId).length>=4)throw Error("Too many Hook access requests");
    const entry:AccessEntry={...input,requestId:randomUUID(),status:"pending",expiresAt:this.now()+this.ttlMs};
    this.entries.set(entry.requestId,entry);
    return this.dto(entry);
  }
  approve(requestId:string){
    this.prune();
    const entry=this.entries.get(requestId);
    if(!entry||entry.status!=="pending")return null;
    entry.status="granted";entry.expiresAt=this.now()+this.ttlMs;
    return this.dto(entry);
  }
  close(deviceId:string,scopeKey:string){
    const existing=this.find(deviceId,scopeKey);if(existing)this.entries.delete(existing.requestId);
    return {status:"locked"} as const;
  }
  revoke(requestId:string){this.prune();return this.entries.delete(requestId);}
  list(){
    this.prune();
    return [...this.entries.values()].map(({scopeKey:_scopeKey,expiresAt,...entry})=>({...entry,expiresAt:new Date(expiresAt).toISOString()}));
  }
}
