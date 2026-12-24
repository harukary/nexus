import {describe,expect,it,vi} from "vitest";
vi.mock("@react-native-async-storage/async-storage",()=>({default:{}}));
import {LocalStateStore,createPendingSend,type PendingForkRequest,type PendingSendRecord} from "../src/state/localStore";
import {executeForkRequest} from "../src/features/conversation/threadForkRequest";
import {NexusApiClient} from "@nexus/client/client";
import {forkReceipt} from "../../packages/client/test-fixtures/thread-contract";

const original:PendingForkRequest={boundary:{kind:"beforeInput",messageId:5,revision:3},
  intent:{kind:"edit",text:"original edit"},clientRequestId:"fork-request",invocations:[]};
function setup(){
  const data=new Map<string,string>();
  const storage={
    getAllKeys:async()=>[...data.keys()],
    multiGet:async(keys:readonly string[])=>keys.map(key=>[key,data.get(key)??null] as [string,string|null]),
    setItem:vi.fn(async(key:string,value:string)=>{data.set(key,value);}),
    removeItem:vi.fn(async(key:string)=>{data.delete(key);})
  };
  const reopen=()=>new LocalStateStore(storage as unknown as ConstructorParameters<typeof LocalStateStore>[0]);
  const bind=(store:LocalStateStore)=>{
    const generation=store.generation("host");
    return {
      getPendingSend:store.getPendingSend,
      setPendingSendPersisted:(host:string,id:string,record:PendingSendRecord|null,expected?:string|null)=>
        store.setPendingSendPersisted(host,id,record,generation,expected),
      preserveForkChild:(host:string,id:string,record:PendingSendRecord)=>store.preserveForkChild(host,id,record,generation)
    };
  };
  const requests:unknown[]=[];
  const respond=vi.fn<()=>Promise<Response>>();
  const client=new NexusApiClient({origin:"https://fixture.example",fetchImpl:async(_url,init)=>{
    expect(init?.method).toBe("POST");
    expect(data.has("nexus.pending.host::thread")).toBe(true);
    requests.push(JSON.parse(String(init?.body)));return respond();
  }});
  const execute=(store:LocalStateStore,request=original,retry=false,deviceId="device",canDispatch=()=>true)=>
    executeForkRequest({client,serverId:"host",conversationId:"thread",deviceId,request,retry,local:bind(store),canDispatch});
  return {data,storage,reopen,requests,respond,execute};
}
describe("durable Mobile fork requests",()=>{
  it("survives a lost reply and reopening, retries the exact stored request and preserves the child's draft",async()=>{
    const {reopen,requests,respond,execute}=setup();
    let store=reopen();
    respond.mockRejectedValueOnce(new Error("connection lost"));
    await expect(execute(store)).rejects.toMatchObject({kind:"network"});
    expect(store.getPendingSend("host","thread")).toMatchObject({fork:original,deviceId:"device",status:"uncertain"});
    store=reopen();
    await store.hydrateThread("host","thread");
    expect(store.getPendingSend("host","thread")?.fork).toEqual(original);
    await expect(execute(store,original,true,"other-device")).rejects.toThrow("original Thread request");
    await expect(execute(store)).rejects.toThrow("original Thread request");
    expect(requests).toEqual([original]);
    store.setDraft("host","child",{text:"new draft"});
    await store.flushThread("host","child");
    respond.mockResolvedValueOnce(Response.json(forkReceipt));
    await expect(execute(store,{...original,intent:{kind:"edit",text:"changed"}},true)).resolves.toMatchObject({sendStatus:"uncertain"});
    expect(requests).toEqual([original,original]);
    expect(store.getPendingSend("host","thread")).toBeNull();
    expect(store.getPendingSend("host","child")).toMatchObject({clientRequestId:"fork-request:send",status:"uncertain",text:"original edit",artifactIds:["attachment"]});
    expect(store.getDraft("host","child").text).toBe("new draft");
  });
  it("retains the parent if a child reservation is already owned by another request",async()=>{
    const {reopen,respond,execute,data}=setup(),store=reopen();
    await store.setPendingSendPersisted("host","child",createPendingSend({clientRequestId:"different",text:"keep me"}));
    respond.mockResolvedValueOnce(Response.json(forkReceipt));
    await expect(execute(store)).rejects.toThrow("Pending request changed");
    expect(store.getPendingSend("host","thread")?.status).toBe("uncertain");
    expect(store.getPendingSend("host","child")?.clientRequestId).toBe("different");
    expect(data.has("nexus.pending.host::thread")).toBe(true);
  });
  it("retains the parent on a failed child write and transfers only once on replay",async()=>{
    const {reopen,respond,execute,storage,data}=setup(),store=reopen();
    storage.setItem.mockImplementationOnce(async(key,value)=>{data.set(key,value);});
    storage.setItem.mockRejectedValueOnce(new Error("disk unavailable"));
    respond.mockResolvedValueOnce(Response.json(forkReceipt));
    await expect(execute(store)).rejects.toThrow("disk unavailable");
    expect(store.getPendingSend("host","thread")?.status).toBe("uncertain");
    expect(store.getPendingSend("host","child")).toBeNull();
    respond.mockResolvedValueOnce(Response.json({...forkReceipt,sendStatus:"failed",sendError:"known failure"}));
    await execute(store,original,true);
    expect(store.getPendingSend("host","child")).toMatchObject({status:"rejected",text:"original edit"});
    expect(store.getPendingSend("host","thread")).toBeNull();
  });
  it("clears a first definite rejection but does not infer non-creation from a rejected replay",async()=>{
    const {reopen,respond,execute}=setup(),store=reopen();
    respond.mockResolvedValueOnce(Response.json({error:"regenerate_ambiguous_input"},{status:409}));
    await expect(execute(store)).rejects.toMatchObject({code:"regenerate_ambiguous_input"});
    expect(store.getPendingSend("host","thread")).toBeNull();
    respond.mockRejectedValueOnce(new Error("connection lost"));
    await expect(execute(store)).rejects.toThrow();
    respond.mockResolvedValueOnce(Response.json({error:"fork_generation_conflict"},{status:409}));
    await expect(execute(store,original,true)).rejects.toMatchObject({code:"fork_generation_conflict"});
    expect(store.getPendingSend("host","thread")?.fork).toEqual(original);
  });
  it("does not submit a new request if its view has already left",async()=>{
    const {reopen,respond,execute}=setup(),store=reopen();
    await expect(execute(store,original,false,"device",()=>false)).resolves.toBeUndefined();
    expect(respond).not.toHaveBeenCalled();
    expect(store.getPendingSend("host","thread")).toBeNull();
  });
});
