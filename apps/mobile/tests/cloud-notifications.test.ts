import {describe,expect,it,vi} from "vitest";
import {CloudNotificationsClient,CloudNotificationsError,isCloudAccessDenied,notificationTargetKind,unreadBadge,validateCloudOrigin,parseManagedPush,notificationContextLabel} from "@nexus/client/cloudNotifications";

const origin="https://cloud.example.test";
const token="header.payload.signature";
const ticket="a".repeat(43);
const installation="10000000-0000-4000-8000-000000000001";
const otherInstallation="10000000-0000-4000-8000-000000000002";
const row={id:12,serverId:"host-a",eventType:"approval.requested",targetId:"thread-a",occurredAt:1000,receivedAt:2000,readAt:null};
function mock(body:unknown,status=200){
  const fetcher=vi.fn<(url:string,init?:RequestInit)=>Promise<Response>>().mockImplementation(async()=>new Response(JSON.stringify(body),{status}));
  return {fetcher,client:new CloudNotificationsClient(origin,async()=>token,installation,fetcher)};
}
describe("managed notification client",()=>{
  it("allows only credential-free HTTPS origins",()=>{
    expect(validateCloudOrigin(origin+"/")).toBe(origin);
    for(const invalid of [undefined,"http://cloud.example.test","https://a:b@cloud.example.test",origin+"/path",origin+"?x=1",origin+"#x"])expect(validateCloudOrigin(invalid)).toBeNull();
    expect(()=>new CloudNotificationsClient(origin,async()=>token,"invalid")).toThrow(CloudNotificationsError);
  });
  it("loads account and scopes its bearer to the configured origin",async()=>{
    const {client,fetcher}=mock({accountId:"account-a",plusActive:true,plusExpiresAt:5000});
    expect(await client.getMe()).toEqual({accountId:"account-a",plusActive:true,plusExpiresAt:5000});
    expect(fetcher).toHaveBeenCalledWith(origin+"/v1/me",expect.objectContaining({method:"GET",headers:{Authorization:"Bearer "+token,Accept:"application/json","X-Nexus-Installation-Id":installation,"X-Nexus-Event-Schema":"2"},redirect:"error",credentials:"omit"}));
  });
  it("validates notification pages and keyset pagination",async()=>{
    const body={items:[row,{...row,id:11}],nextBefore:11,unreadCount:2};
    const {client,fetcher}=mock(body);
    expect(await client.getInbox("unread",13)).toEqual(body);
    expect(fetcher).toHaveBeenCalledWith(origin+"/v1/notifications?filter=unread&limit=30&before=13",expect.anything());
    await expect(client.getInbox("all",0)).rejects.toMatchObject({code:"invalid_query"});
  });
  it("preserves shared names and tolerates legacy or invalid optional context",async()=>{
    const context={projectName:"Sample",threadName:"実装 😀",automationName:"Build"};
    const {client}=mock({items:[{...row,context}],nextBefore:null,unreadCount:1});
    expect((await client.getInbox("all")).items[0]?.context).toEqual(context);
    expect(notificationContextLabel(context)).toBe("Sample · 実装 😀 · Build");
    expect(notificationContextLabel({threadName:"Only thread"})).toBe("Only thread");
    expect(notificationContextLabel(undefined)).toBe("");
    for(const context of [{threadName:"x".repeat(81)},{threadName:"😀".repeat(61)},{threadName:"bad\nline"},{prompt:"private"}]){
      const result=await mock({items:[{...row,context}],nextBefore:null,unreadCount:1}).client.getInbox("all");
      expect(result.items[0]).toEqual(row);
    }
  });
  it("rejects malformed, unordered or filter-inconsistent responses",async()=>{
    for(const items of [[{...row,eventType:"unknown"}],[row,{...row,id:13}],[row,{...row}],[{...row,readAt:2000}]]){
      await expect(mock({items,nextBefore:null,unreadCount:1}).client.getInbox("unread")).rejects.toMatchObject({code:"invalid_response"});
    }
    await expect(mock({items:[row],nextBefore:99,unreadCount:1}).client.getInbox("all")).rejects.toMatchObject({code:"invalid_response"});
  });
  it("marks one or all through the visible boundary and validates unread counts",async()=>{
    const {client,fetcher}=mock({unreadCount:0});
    expect(await client.markRead(12)).toBe(0);
    expect(fetcher).toHaveBeenLastCalledWith(origin+"/v1/notifications/12/read",expect.objectContaining({method:"POST"}));
    expect(await client.markAllRead(12)).toBe(0);
    expect(fetcher).toHaveBeenLastCalledWith(origin+"/v1/notifications/read-all",expect.objectContaining({method:"POST",body:JSON.stringify({throughId:12})}));
    await expect(mock({unreadCount:101}).client.getUnreadCount()).rejects.toMatchObject({code:"invalid_response"});
  });
  it("maps authorization errors without exposing response contents",async()=>{
    for(const status of [401,403]){
      const error=await mock({secret:"private"},status).client.getUnreadCount().catch(e=>e);
      expect(isCloudAccessDenied(error)).toBe(true);
      expect(error.message).not.toContain("private");
    }
    expect(isCloudAccessDenied(new CloudNotificationsError(429,"rate_limited"))).toBe(false);
  });
  it("rejects a redirected response",async()=>{
    const response=new Response(JSON.stringify({unreadCount:1}));
    Object.defineProperty(response,"redirected",{value:true});
    const client=new CloudNotificationsClient(origin,async()=>token,installation,vi.fn<(url:string,init?:RequestInit)=>Promise<Response>>().mockResolvedValue(response));
    await expect(client.getUnreadCount()).rejects.toMatchObject({code:"unexpected_redirect"});
  });
  it("bootstraps an explicit account with a Firebase token and preserves backend error codes",async()=>{
    const me={accountId:"account-a",plusActive:false,plusExpiresAt:null};
    const {client,fetcher}=mock(me,201);
    expect(await client.createAccount()).toEqual(me);
    expect(fetcher).toHaveBeenCalledWith(origin+"/v1/account",expect.objectContaining({
      method:"POST",headers:{Accept:"application/json",Authorization:"Bearer "+token,"X-Nexus-Installation-Id":installation,"X-Nexus-Event-Schema":"2"}
    }));
    await expect(mock({error:"account_not_found"},404).client.getMe()).rejects.toMatchObject({code:"account_not_found"});
    await expect(mock({error:"account_disabled"},403).client.getMe()).rejects.toMatchObject({code:"account_disabled"});
    await expect(mock({error:"auth_unavailable"},503).client.getMe()).rejects.toMatchObject({code:"auth_unavailable"});
    await expect(mock({error:"region_unavailable"},403).client.createAccount()).rejects.toMatchObject({code:"region_unavailable"});
  });
  it("refreshes an invalid ID token once for safe reads without replaying destructive operations",async()=>{
    const getToken=vi.fn(async(force:boolean)=>force?"header.fresh.signature":token);
    const fetcher=vi.fn<(url:string,init?:RequestInit)=>Promise<Response>>()
      .mockImplementationOnce(async()=>Response.json({error:"invalid_auth"},{status:401}))
      .mockImplementationOnce(async()=>Response.json({unreadCount:3}));
    const client=new CloudNotificationsClient(origin,getToken,installation,fetcher);
    expect(await client.getUnreadCount()).toBe(3);
    expect(getToken.mock.calls).toEqual([[false],[true]]);
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({Authorization:"Bearer header.fresh.signature"});
    fetcher.mockImplementation(async()=>Response.json({error:"invalid_auth"},{status:401}));
    await expect(client.getUnreadCount()).rejects.toMatchObject({code:"invalid_auth"});
    expect(fetcher).toHaveBeenCalledTimes(4);
    await expect(client.deleteAccount()).rejects.toMatchObject({code:"invalid_auth"});
    expect(fetcher).toHaveBeenCalledTimes(5);
    fetcher.mockImplementation(async()=>Response.json({error:"auth_unavailable"},{status:503}));
    await expect(client.getUnreadCount()).rejects.toMatchObject({code:"auth_unavailable"});
    expect(fetcher).toHaveBeenCalledTimes(6);
  });
  it("invalidates old account requests and results even if the transport ignores abort",async()=>{
    let release!:(response:Response)=>void;
    const pending=new Promise<Response>(resolve=>{release=resolve;});
    const fetcher=vi.fn(async()=>pending);
    const source=vi.fn(async()=>token);
    const client=new CloudNotificationsClient(origin,source,installation,fetcher);
    const result=client.getUnreadCount();
    await vi.waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(1));
    client.dispose();release(Response.json({unreadCount:5}));
    await expect(result).rejects.toMatchObject({code:"account_changed"});
    await expect(client.getMe()).rejects.toMatchObject({code:"account_changed"});
    expect(source).toHaveBeenCalledTimes(1);
  });
  it("validates Host enrollment tickets and never returns a sender token",async()=>{
    const {client,fetcher}=mock({ticket,serverId:"host-a",expiresAt:1000});
    expect(await client.createHostTicket("host-a")).toEqual({ticket,serverId:"host-a",expiresAt:1000});
    expect(fetcher).toHaveBeenCalledWith(origin+"/v1/hosts/enrollment",expect.objectContaining({body:JSON.stringify({serverId:"host-a"})}));
    await expect(client.createHostTicket("host-b")).rejects.toMatchObject({code:"invalid_response"});
    expect(await mock({hosts:[{serverId:"host-a"}]}).client.getHosts()).toEqual([{serverId:"host-a"}]);
  });
  it("uses installation unlink and confirmed authenticated deletion paths",async()=>{
    const {client,fetcher}=mock({ok:true});
    await client.removePushDevice();await client.deleteAccount();await client.revokeHost("host-a");await client.removePushDevice(otherInstallation);
    expect(fetcher).toHaveBeenNthCalledWith(1,origin+"/v1/push/device",expect.objectContaining({method:"DELETE"}));
    expect(fetcher).toHaveBeenNthCalledWith(2,origin+"/v1/me",expect.objectContaining({method:"DELETE",body:JSON.stringify({confirm:true})}));
    expect(fetcher).toHaveBeenNthCalledWith(3,origin+"/v1/hosts/host-a",expect.objectContaining({method:"DELETE"}));
    expect(fetcher).toHaveBeenNthCalledWith(4,origin+"/v1/push/devices/"+otherInstallation,expect.objectContaining({method:"DELETE"}));
  });
  it("validates push rules and confines device registration to authenticated cloud requests",async()=>{
    const data={configured:true,registered:false,devices:[],hosts:[{serverId:"host-a",eventTypes:["turn.completed"]}]};
    expect(await mock(data).client.getPushSettings()).toEqual(data);
    const device={installationId:installation,platform:"ios",registeredAt:1000,renewedAt:2000,expiresAt:3000};
    expect(await mock({...data,registered:true,devices:[device]}).client.getPushSettings()).toEqual({...data,registered:true,devices:[device]});
    await expect(mock({...data,devices:[device]}).client.getPushSettings()).rejects.toMatchObject({code:"invalid_response"});
    await expect(mock({...data,hosts:[{serverId:"host-a",eventTypes:["stream.chunk"]}]}).client.getPushSettings()).rejects.toMatchObject({code:"invalid_response"});
    const {client,fetcher}=mock({ok:true});
    await client.setPushRule("host-a",["turn.completed"]);
    await client.registerPushDevice({token:"ExpoPushToken[fixtureDeviceToken123]",platform:"ios",locale:"ja"});
    await client.removePushDevice();
    await client.setPushHosts(["host-a"]);
    expect(fetcher).toHaveBeenNthCalledWith(4,origin+"/v1/push/device/hosts",expect.objectContaining({method:"PUT",body:JSON.stringify({serverIds:["host-a"]})}));
    expect(fetcher).toHaveBeenNthCalledWith(1,origin+"/v1/push/hosts/host-a",expect.objectContaining({method:"PUT",body:JSON.stringify({eventTypes:["turn.completed"]})}));
    expect(fetcher).toHaveBeenNthCalledWith(2,origin+"/v1/push/device",expect.objectContaining({method:"PUT"}));
    expect(fetcher).toHaveBeenNthCalledWith(3,origin+"/v1/push/device",expect.objectContaining({method:"DELETE"}));
    await expect(client.setPushRule("host-a",["turn.completed","turn.completed"])).rejects.toMatchObject({code:"invalid_push_rule"});
  });
  it("resolves a tapped notification only through an account-scoped inbox lookup",async()=>{
    const payload={kind:"nexus.notification",accountId:"account-a",notificationId:12};
    expect(parseManagedPush(payload,"account-a")).toBe(12);
    expect(parseManagedPush(payload,"account-b")).toBeNull();
    for(const invalid of [{...payload,notificationId:"12"},{...payload,notificationId:0},{...payload,notificationId:1.5},{...payload,kind:"other"},null])
      expect(parseManagedPush(invalid,"account-a")).toBeNull();
    const {client,fetcher}=mock(row);
    expect(await client.getNotification(12)).toEqual(row);
    expect(fetcher).toHaveBeenCalledWith(origin+"/v1/notifications/12",expect.objectContaining({method:"GET"}));
    await expect(client.getNotification(13)).rejects.toMatchObject({code:"invalid_response"});
  });
  it("reads verified billing status and requests refresh without client claims",async()=>{
    const status={configured:true,active:true,checkedAt:1000,expiresAt:2000,store:"app_store",autoRenews:false,pending:false};
    const {client,fetcher}=mock(status);
    expect(await client.getBillingStatus()).toEqual(status);
    expect(await client.refreshBilling()).toEqual(status);
    expect(fetcher).toHaveBeenNthCalledWith(1,origin+"/v1/billing/status",expect.objectContaining({method:"GET"}));
    expect(fetcher).toHaveBeenNthCalledWith(2,origin+"/v1/billing/refresh",expect.objectContaining({method:"POST"}));
    expect(fetcher.mock.calls[1]?.[1]?.body).toBeUndefined();
    await expect(mock({...status,store:"other"}).client.getBillingStatus()).rejects.toMatchObject({code:"invalid_response"});
    await expect(mock({...status,active:"true"}).client.getBillingStatus()).rejects.toMatchObject({code:"invalid_response"});
  });
  it("maps event targets and caps the display badge",()=>{
    expect(notificationTargetKind("approval.requested")).toBe("thread");
    expect(notificationTargetKind("automation.failed")).toBe("automation");
    expect(notificationTargetKind("task.completed")).toBe("task");
    expect(unreadBadge(0)).toBeNull();
    expect(unreadBadge(99)).toBe("99");
    expect(unreadBadge(100)).toBe("99+");
  });
});
