/** Optional managed inbox. Never reuse a local Host credential for this API. */
export const CLOUD_EVENT_TYPES = [
  "approval.requested", "question.requested", "turn.completed", "turn.failed",
  "automation.completed", "automation.failed", "task.completed", "task.failed",
  "turn.interrupted", "queue.paused", "goal.completed", "goal.stopped", "automation.stopped", "host.started", "host.restart_completed", "host.restart_failed", "host.update_completed", "host.update_failed", "backend.unavailable", "usage.low", "usage.exhausted", "usage.recovered"
] as const;
export type CloudEventType = typeof CLOUD_EVENT_TYPES[number];
export type NotificationContext={projectName?:string;threadName?:string;automationName?:string};
export function notificationContextLabel(context:NotificationContext|undefined):string{
  return context?[context.projectName,context.threadName,context.automationName].filter(Boolean).join(" · "):"";
}
export type CloudNotification = {
  id: number;
  serverId: string;
  eventType: CloudEventType;
  targetId: string;
  occurredAt: number;
  receivedAt: number;
  readAt: number | null;
  context?: NotificationContext;
};
/** `subject` groups repeats of one kind about one Thread or run. */
export type CloudNotificationState = { id: number; read: boolean; subject: string };
export type CloudInboxPage = {
  items: CloudNotification[];
  nextBefore: number | null;
  unreadCount: number; // 100 means 99+
};
export type CloudAccount = {
  accountId: string;
  plusActive: boolean;
  plusExpiresAt: number | null;
};
export type CloudBillingStatus={
  configured:boolean;
  active:boolean;
  checkedAt:number|null;
  expiresAt:number|null;
  store:"app_store"|"play_store"|null;
  autoRenews:boolean|null;
  pending:boolean;
};
export type InboxFilter = "all" | "unread";
export type CloudHostLinkStatus = {configured:boolean;origin:string|null;serverId:string;accountId:string|null;includeNotificationContext?:boolean};
export type CloudHost = {serverId:string};
export type CloudPushDevice = {installationId:string;platform:"ios"|"android";registeredAt:number;renewedAt:number;expiresAt:number};
export type CloudPushSettings = {configured:boolean;registered:boolean;devices:CloudPushDevice[];hosts:Array<{serverId:string;eventTypes:CloudEventType[]}>};
export type CloudTokenSource = (forceRefresh:boolean)=>Promise<string>;
type CloudFetch = (url:string,init?:RequestInit)=>Promise<Response>;

export function validateCloudOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}
function id(value: unknown): value is number { return integer(value) && value > 0; }
function reference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}
function timestamp(value: unknown): value is number { return integer(value) && value >= 0; }
function count(value: unknown): number {
  if (!record(value) || !integer(value.unreadCount) || value.unreadCount < 0 || value.unreadCount > 100)
    throw new CloudNotificationsError(502, "invalid_response");
  return value.unreadCount;
}
function parseBilling(value:unknown):CloudBillingStatus{
  if(!record(value)||typeof value.configured!=="boolean"||typeof value.active!=="boolean"||typeof value.pending!=="boolean"||
    !(value.checkedAt===null||timestamp(value.checkedAt))||!(value.expiresAt===null||timestamp(value.expiresAt))||
    !(value.store===null||value.store==="app_store"||value.store==="play_store")||
    !(value.autoRenews===null||typeof value.autoRenews==="boolean"))
    throw new CloudNotificationsError(502,"invalid_response");
  return {configured:value.configured,active:value.active,checkedAt:value.checkedAt,expiresAt:value.expiresAt,
    store:value.store,autoRenews:value.autoRenews,pending:value.pending};
}
function parseNotificationContext(value:unknown):NotificationContext|undefined{
  if(!record(value))return undefined;
  const keys=["projectName","threadName","automationName"] as const;
  if(Object.keys(value).some(key=>!(keys as readonly string[]).includes(key)))return undefined;
  const context:NotificationContext={};
  for(const key of keys){
    if(!Object.hasOwn(value,key))continue;
    const name=value[key];
    if(typeof name!=="string"||!name.length||name!==name.trim()||/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(name)||[...name].length>80||[...name].reduce((sum,char)=>{const cp=char.codePointAt(0)!;return sum+(cp<=0x7f?1:cp<=0x7ff?2:cp<=0xffff?3:4);},0)>240)return undefined;
    context[key]=name;
  }
  return Object.keys(context).length?context:undefined;
}
function parseRow(value: unknown): CloudNotification {
  if (!record(value) || !id(value.id) || !reference(value.serverId) || !reference(value.targetId) ||
      typeof value.eventType !== "string" || !CLOUD_EVENT_TYPES.includes(value.eventType as CloudEventType) ||
      !timestamp(value.occurredAt) || !timestamp(value.receivedAt) ||
      !(value.readAt === null || timestamp(value.readAt))) {
    throw new CloudNotificationsError(502, "invalid_response");
  }
  const context=parseNotificationContext(value.context);
  return { id: value.id, serverId: value.serverId, targetId: value.targetId,
    eventType: value.eventType as CloudEventType, occurredAt: value.occurredAt,
    receivedAt: value.receivedAt, readAt: value.readAt,...(context?{context}:{}) };
}

export class CloudNotificationsError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code); this.name = "CloudNotificationsError";
  }
}

export function isCloudAccessDenied(error: unknown): boolean {
  return error instanceof CloudNotificationsError && (error.status === 401 || error.status === 403);
}

function credential(value:unknown):value is string {
  return typeof value==="string"&&/^[A-Za-z0-9_-]{43}$/.test(value);
}
function accepted(value:unknown):void {
  if(!record(value)||value.ok!==true)throw new CloudNotificationsError(502,"invalid_response");
}
export function validInstallationId(value:unknown):value is string{
  return typeof value==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
const errorCodes=new Map<number,readonly string[]>([
  [400,["invalid_installation_id","invalid_deletion","invalid_push_hosts"]],
  [401,["invalid_auth","reauthentication_required","apple_reauthentication_required"]],
  [403,["plus_required","account_disabled","region_unavailable"]],
  [404,["account_not_found","notification_not_found","host_not_found","push_device_not_found","not_found"]],
  [409,["push_device_conflict_or_limit","event_key_conflict"]],
  [429,["account_creation_limited","host_enrollment_limit","billing_refresh_limited","event_limit"]],
  [503,["auth_unavailable","service_unavailable","service_disabled","deletion_pending","push_unavailable","billing_unavailable"]]
]);
function errorCode(status:number,value:unknown):string{
  if(record(value)&&typeof value.error==="string"&&errorCodes.get(status)?.includes(value.error))return value.error;
  return status===401?"invalid_auth":status===403?"access_denied":status===429?"rate_limited":"cloud_unavailable";
}
function parseAccount(value:unknown):CloudAccount{
  if(!record(value)||!reference(value.accountId)||typeof value.plusActive!=="boolean"||
    !(value.plusExpiresAt===null||timestamp(value.plusExpiresAt)))throw new CloudNotificationsError(502,"invalid_response");
  return {accountId:value.accountId,plusActive:value.plusActive,plusExpiresAt:value.plusExpiresAt};
}

export class CloudNotificationsClient {
  readonly origin:string;
  private readonly lifetime=new AbortController();
  constructor(origin:string,private readonly getIdToken:CloudTokenSource,
    readonly installationId:string,private readonly fetcher:CloudFetch=fetch){
    const validated=validateCloudOrigin(origin);
    if(!validated||typeof getIdToken!=="function"||!validInstallationId(installationId))
      throw new CloudNotificationsError(400,"invalid_cloud_identity");
    this.origin=validated;
  }
  /** Invalidates every in-flight result and prevents reuse after an account switch. */
  dispose():void{this.lifetime.abort();}
  assertActive():void{
    if(this.lifetime.signal.aborted)throw new CloudNotificationsError(401,"account_changed");
  }
  private async request(path:string,method="GET",body?:unknown,signal?:AbortSignal):Promise<unknown>{
    // Only safe reads and explicit idempotent bootstrap are replayed. Never
    // automatically replay a purchase, Host enrollment, or deletion.
    const retryable=method==="GET"||(method==="POST"&&path==="/v1/account");
    const controller=new AbortController(),abort=()=>controller.abort();
    const timeout=setTimeout(abort,20000);
    const lifetime=this.lifetime.signal;
    for(const source of [lifetime,signal]){
      if(source?.aborted)abort();else source?.addEventListener("abort",abort,{once:true});
    }
    const check=()=>{
      this.assertActive();
      if(controller.signal.aborted)throw new CloudNotificationsError(503,"request_cancelled");
    };
    try{
      for(let attempt=0;attempt<2;attempt++){
        check();
        const token=await this.getIdToken(attempt===1);
        check();
        if(typeof token!=="string"||token.length>8192||! /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
          throw new CloudNotificationsError(401,"invalid_auth");
        const headers:Record<string,string>={Accept:"application/json",Authorization:"Bearer "+token,
          "X-Nexus-Installation-Id":this.installationId,"X-Nexus-Event-Schema":"2"};
        if(body!==undefined)headers["Content-Type"]="application/json";
        const response=await this.fetcher(this.origin+path,{method,headers,redirect:"error",credentials:"omit",signal:controller.signal,
          ...(body!==undefined?{body:JSON.stringify(body)}:{})});
        check();
        if(response.redirected||(response.url&&new URL(response.url).origin!==this.origin))
          throw new CloudNotificationsError(502,"unexpected_redirect");
        let value:unknown;
        try{value=await response.json();}
        catch{if(response.ok)throw new CloudNotificationsError(502,"invalid_response");}
        check();
        if(response.ok)return value;
        const code=errorCode(response.status,value);
        if(attempt===0&&retryable&&response.status===401&&code==="invalid_auth")continue;
        throw new CloudNotificationsError(response.status,code);
      }
      throw new CloudNotificationsError(401,"invalid_auth");
    }finally{
      clearTimeout(timeout);
      for(const source of [lifetime,signal])source?.removeEventListener("abort",abort);
    }
  }
  async getMe(signal?:AbortSignal):Promise<CloudAccount>{
    return parseAccount(await this.request("/v1/me","GET",undefined,signal));
  }
  async createAccount():Promise<CloudAccount>{
    return parseAccount(await this.request("/v1/account","POST"));
  }
  async getBillingStatus(signal?:AbortSignal):Promise<CloudBillingStatus>{
    return parseBilling(await this.request("/v1/billing/status","GET",undefined,signal));
  }
  async refreshBilling():Promise<CloudBillingStatus>{
    return parseBilling(await this.request("/v1/billing/refresh","POST"));
  }
  async deleteAccount():Promise<void>{accepted(await this.request("/v1/me","DELETE",{confirm:true}));}
  async getHosts(signal?:AbortSignal):Promise<CloudHost[]>{
    const value=await this.request("/v1/hosts","GET",undefined,signal);
    if(!record(value)||!Array.isArray(value.hosts)||value.hosts.length>5||
      value.hosts.some(h=>!record(h)||!reference(h.serverId)))throw new CloudNotificationsError(502,"invalid_response");
    return value.hosts.map(h=>({serverId:h.serverId}));
  }
  async createHostTicket(serverId:string):Promise<{ticket:string;serverId:string;expiresAt:number}>{
    if(!reference(serverId))throw new CloudNotificationsError(400,"invalid_server_id");
    const value=await this.request("/v1/hosts/enrollment","POST",{serverId});
    if(!record(value)||value.serverId!==serverId||!credential(value.ticket)||!timestamp(value.expiresAt))
      throw new CloudNotificationsError(502,"invalid_response");
    return {ticket:value.ticket,serverId,expiresAt:value.expiresAt};
  }
  async revokeHost(serverId:string):Promise<void>{
    if(!reference(serverId))throw new CloudNotificationsError(400,"invalid_server_id");
    accepted(await this.request("/v1/hosts/"+encodeURIComponent(serverId),"DELETE"));
  }
  async getPushSettings(signal?:AbortSignal):Promise<CloudPushSettings>{
    const value=await this.request("/v1/push/settings","GET",undefined,signal);
    if(!record(value)||typeof value.configured!=="boolean"||typeof value.registered!=="boolean"||
      !Array.isArray(value.hosts)||value.hosts.length>5||
      !Array.isArray(value.devices)||value.devices.length>5)throw new CloudNotificationsError(502,"invalid_response");
    const devices=value.devices.map(d=>{
      if(!record(d)||!validInstallationId(d.installationId)||(d.platform!=="ios"&&d.platform!=="android")||
        !timestamp(d.registeredAt)||!timestamp(d.renewedAt)||!timestamp(d.expiresAt)||
        d.registeredAt>d.renewedAt||d.renewedAt>=d.expiresAt)throw new CloudNotificationsError(502,"invalid_response");
      return {installationId:d.installationId,platform:d.platform,registeredAt:d.registeredAt,
        renewedAt:d.renewedAt,expiresAt:d.expiresAt} as CloudPushDevice;
    });
    if(new Set(devices.map(d=>d.installationId)).size!==devices.length||
      value.registered!==devices.some(d=>d.installationId===this.installationId))
      throw new CloudNotificationsError(502,"invalid_response");
    const hosts=value.hosts.map(h=>{
      if(!record(h)||!reference(h.serverId)||!Array.isArray(h.eventTypes)||
        h.eventTypes.length>CLOUD_EVENT_TYPES.length||new Set(h.eventTypes).size!==h.eventTypes.length||
        h.eventTypes.some(type=>!CLOUD_EVENT_TYPES.includes(type)))throw new CloudNotificationsError(502,"invalid_response");
      return {serverId:h.serverId,eventTypes:h.eventTypes as CloudEventType[]};
    });
    return {configured:value.configured,registered:value.registered,devices,hosts};
  }
  async setPushRule(serverId:string,eventTypes:CloudEventType[]):Promise<void>{
    if(!reference(serverId)||new Set(eventTypes).size!==eventTypes.length||eventTypes.some(type=>!CLOUD_EVENT_TYPES.includes(type)))
      throw new CloudNotificationsError(400,"invalid_push_rule");
    accepted(await this.request("/v1/push/hosts/"+encodeURIComponent(serverId),"PUT",{eventTypes}));
  }
  async registerPushDevice(input:{token:string;platform:"ios"|"android";locale:"ja"|"en"}):Promise<void>{
    accepted(await this.request("/v1/push/device","PUT",input));
  }
  /** Limits this installation's pushes to the Hosts it has paired. */
  async setPushHosts(serverIds:string[]):Promise<void>{
    accepted(await this.request("/v1/push/device/hosts","PUT",{serverIds}));
  }
  async removePushDevice(installationId=this.installationId):Promise<void>{
    if(!validInstallationId(installationId))throw new CloudNotificationsError(400,"invalid_installation_id");
    accepted(await this.request(installationId===this.installationId?"/v1/push/device":
      "/v1/push/devices/"+encodeURIComponent(installationId),"DELETE"));
  }
  async getInbox(filter: InboxFilter, before: number | null = null, signal?: AbortSignal): Promise<CloudInboxPage> {
    if ((filter !== "all" && filter !== "unread") || (before !== null && !id(before)))
      throw new CloudNotificationsError(400, "invalid_query");
    const value = await this.request("/v1/notifications?filter=" + filter + "&limit=30" +
      (before !== null ? "&before=" + before : ""), "GET", undefined, signal);
    if (!record(value) || !Array.isArray(value.items) || value.items.length > 30 ||
        !(value.nextBefore === null || id(value.nextBefore)))
      throw new CloudNotificationsError(502, "invalid_response");
    const items = value.items.map(parseRow);
    if (items.some((item, i) => (i > 0 && item.id >= items[i - 1]!.id) ||
      (before !== null && item.id >= before) || (filter === "unread" && item.readAt !== null)) ||
      (value.nextBefore !== null && items.at(-1)?.id !== value.nextBefore))
      throw new CloudNotificationsError(502, "invalid_response");
    return {items, nextBefore: value.nextBefore, unreadCount: count(value)};
  }
  async getNotification(notificationId:number,signal?:AbortSignal):Promise<CloudNotification>{
    if(!id(notificationId))throw new CloudNotificationsError(400,"invalid_notification");
    const row=parseRow(await this.request("/v1/notifications/"+notificationId,"GET",undefined,signal));
    if(row.id!==notificationId)throw new CloudNotificationsError(502,"invalid_response");
    return row;
  }
  async getUnreadCount(signal?: AbortSignal): Promise<number> {
    return count(await this.request("/v1/notifications/unread-count", "GET", undefined, signal));
  }
  async markRead(notificationId: number): Promise<number> {
    if (!id(notificationId)) throw new CloudNotificationsError(400, "invalid_notification");
    return count(await this.request("/v1/notifications/" + notificationId + "/read", "POST"));
  }
  async markAllRead(throughId: number): Promise<number> {
    if (!id(throughId)) throw new CloudNotificationsError(400, "invalid_read_boundary");
    return count(await this.request("/v1/notifications/read-all", "POST", {throughId}));
  }
  async getNotificationStates(ids:number[],signal?:AbortSignal):Promise<CloudNotificationState[]>{
    if(!ids.length||ids.length>100||!ids.every(value=>id(value)))throw new CloudNotificationsError(400,"invalid_notification");
    const value=await this.request("/v1/notifications/states","POST",{ids},signal);
    if(!record(value)||!Array.isArray(value.items))throw new CloudNotificationsError(502,"invalid_response");
    return value.items.map(item=>{
      if(!record(item)||!id(item.id)||typeof item.read!=="boolean"||typeof item.subject!=="string")
        throw new CloudNotificationsError(502,"invalid_response");
      return {id:item.id,read:item.read,subject:item.subject};
    });
  }
  async markTargetRead(serverId: string, targetId: string, throughOccurredAt: number): Promise<number> {
    if (
      !/^[A-Za-z0-9._:-]{1,128}$/.test(serverId) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(targetId) ||
      !Number.isSafeInteger(throughOccurredAt) ||
      throughOccurredAt <= 0
    ) {
      throw new CloudNotificationsError(400, "invalid_read_boundary");
    }
    return count(await this.request("/v1/notifications/read-target", "POST", {serverId, targetId, throughOccurredAt}));
  }
}

/** "inbox" events describe Host or backend state and have nothing further to open. */
export function notificationTargetKind(eventType: CloudEventType): "thread" | "automation" | "task" | "inbox" {
  if (/^(host|backend|usage)\./.test(eventType)) return "inbox";
  if (eventType.startsWith("automation.")) return "automation";
  if (eventType.startsWith("task.")) return "task";
  return "thread";
}
export function parseManagedPush(data:unknown,accountId:string):number|null{
  if(!record(data)||data.kind!=="nexus.notification"||data.accountId!==accountId||!id(data.notificationId))return null;
  return data.notificationId;
}
/** Identifies an OS notification still in the tray. Android entries drawn by FCM
 * carry no data; expo-notifications exposes their tag only inside the identifier
 * `expo-notifications://foreign_notifications?tag=…&id=…`. Connect sets the tag. */
export function parsePresentedPush(request:{identifier:string;content:{data?:unknown}},accountId:string):number|null{
  const fromData=parseManagedPush(request.content.data,accountId);
  if(fromData!==null)return fromData;
  const encoded=/^expo-notifications:\/\/foreign_notifications\?(?:[^#]*&)?tag=([^&#]*)/.exec(request.identifier)?.[1];
  if(encoded===undefined)return null;
  let tag:string;
  try{tag=decodeURIComponent(encoded);}catch{return null;}
  const match=/^nexus\.notification:([1-9][0-9]*):(.+)$/.exec(tag);
  if(!match||match[2]!==accountId)return null;
  const notificationId=Number(match[1]);
  return id(notificationId)?notificationId:null;
}
export function unreadBadge(count: number): string | null {
  return count <= 0 ? null : count >= 100 ? "99+" : String(count);
}
