import {beforeEach,describe,expect,it,vi} from "vitest";
import type {ConversationSnapshot} from "@nexus/client/types";
import {LocalStateStore,type PendingSendRecord} from "../src/state/localStore";
import {useThreadComposer} from "../src/features/conversation/useThreadComposer";
import {useThreadOperation} from "../src/features/conversation/useThreadOperation";

const mock=vi.hoisted(()=>({
  slots:[] as {current:unknown}[],index:0,alert:vi.fn(),
  api:{sendMessage:vi.fn(),uploadArtifact:vi.fn(),getSendRequest:vi.fn(),enqueueInput:vi.fn()}
}));
// Re-render the hooks with the same state/ref slots. Network responses are
// released explicitly, independently of storage and foreground effects.
vi.mock("react",async importOriginal=>{
  function useRef(current:unknown){return mock.slots[mock.index++]??={current};}
  return {...await importOriginal<typeof import("react")>(),useRef,useEffect:()=>{},
    useState:(initial:unknown)=>{
      const slot=useRef(initial);
      return [slot.current,(value:unknown)=>{slot.current=typeof value==="function"?value(slot.current):value;}];
    }};
});
vi.mock("react-native",()=>({Alert:{alert:mock.alert}}));
vi.mock("@react-native-async-storage/async-storage",()=>({default:{setItem:async()=>{}}}));
vi.mock("expo-file-system",()=>({File:class {base64(){return "AQ==";}}}));
vi.mock("expo-image-picker",()=>({}));
vi.mock("expo-document-picker",()=>({getDocumentAsync:async()=>({canceled:false,assets:[{name:"a"},{name:"b"}]})}));
vi.mock("../src/components/AttachmentThumbnail",()=>({seedThumbnailCacheFromBase64:()=>null}));
vi.mock("../src/state/previewCache",()=>({previewScopeFromProfile:()=>({})}));
vi.mock("../src/state/authStore",()=>({useAuth:()=>({apiClient:mock.api,activeProfile:{serverId:"s",deviceId:"d"}})}));
vi.mock("../src/i18n/I18nProvider",()=>({useI18n:()=>({locale:"en",t:(key:string)=>key})}));

const snapshot={conversation:{},turns:[],interactions:[],aiSettings:{effective:{backend:"codex"},revision:1}} as unknown as ConversationSnapshot;
const paste={mimeType:"image/png",contentBase64:"AQ=="};
const uploaded=(artifactId:string)=>({artifactId,fileName:artifactId+".png"});
async function fixture(){
  const data=new Map<string,string>();
  const store=new LocalStateStore({
    multiGet:async()=>[],setItem:async(key:string,value:string)=>{data.set(key,value);},
    removeItem:async(key:string)=>{data.delete(key);}
  } as unknown as ConstructorParameters<typeof LocalStateStore>[0]);
  await store.hydrateThread("s","c");
  const edit=(text:string,artifactIds:string[]=[])=>store.setDraft("s","c",{text,artifactIds});
  const draft=()=>store.getDraft("s","c");
  const pending=()=>store.getPendingSend("s","c");
  function render(options:{snapshot?:ConversationSnapshot;isHydrated?:boolean}={}){
    mock.index=0;
    return useThreadComposer({conversationId:"c",snapshot, ...options,operation:useThreadOperation(true),
      local:{isHydrated:options.isHydrated??true,getDraft:store.getDraft,setDraft:store.setDraft,
        clearDraftIfUnchanged:store.clearDraftIfUnchanged,getPendingSend:store.getPendingSend,
        flushDraft:(s:string,id:string)=>store.flushThread(s,id,true),
        setPendingSendPersisted:(s:string,id:string,record:PendingSendRecord|null,expected:string|null)=>
          store.setPendingSendPersisted(s,id,record,undefined,expected)
      } as Parameters<typeof useThreadComposer>[0]["local"],
      updateQueue:vi.fn(),invalidateConversation:vi.fn(),followAfterSend:vi.fn(),onFreshThread:vi.fn()});
  }
  return {edit,draft,pending,render,data};
}

beforeEach(()=>{mock.slots=[];vi.resetAllMocks();});
describe("Mobile composer admission and recovery",()=>{
  it("keeps unloaded, unhydrated and archived drafts locked",async()=>{
    const {render}=await fixture();
    for(const options of [{snapshot:undefined},{isHydrated:false},{snapshot:{...snapshot,conversation:{...snapshot.conversation,archivedAt:"archived"}}}]){
      expect(render(options)).toMatchObject({editable:false,canSubmit:false,canAttach:false});
    }
  });

  it("keeps editing through a batch and appends only to the latest remaining IDs",async()=>{
    const {render,edit,draft}=await fixture();
    edit("first",["remove"]);
    const second=Promise.withResolvers<ReturnType<typeof uploaded>>();
    mock.api.uploadArtifact.mockResolvedValueOnce(uploaded("a")).mockReturnValueOnce(second.promise);
    const initial=render(),upload=initial.attachFile();
    await initial.handleSend("send");
    await vi.waitFor(()=>expect(mock.api.uploadArtifact).toHaveBeenCalledTimes(2));
    expect(render()).toMatchObject({editable:true,canSubmit:false,canAttach:false});
    edit("edited",["a"]);
    await render().attachPastedImage(paste);
    await render().handleSend("send");
    expect(mock.api.sendMessage).not.toHaveBeenCalled();
    expect(mock.api.uploadArtifact).toHaveBeenCalledTimes(2);
    second.resolve(uploaded("b"));await upload;
    expect(draft()).toMatchObject({text:"edited",artifactIds:["a","b"]});
    expect(render()).toMatchObject({editable:true,canSubmit:true,canAttach:true});
  });

  it.each([true,false])("preserves same-clock input when acceptance precedes upload completion = %s",async(acceptFirst)=>{
    const {render,edit,draft,pending}=await fixture();
    const clock=vi.spyOn(Date,"now").mockReturnValue(12345);
    try{
      edit("original",["old"]);
      const receipt=Promise.withResolvers<{status:string}>(),file=Promise.withResolvers<ReturnType<typeof uploaded>>();
      mock.api.sendMessage.mockReturnValueOnce(receipt.promise);
      mock.api.uploadArtifact.mockReturnValueOnce(file.promise);
      const send=render().handleSend("send");
      await vi.waitFor(()=>expect(mock.api.sendMessage).toHaveBeenCalledOnce());
      expect(render()).toMatchObject({editable:true,canSubmit:false,canAttach:true});
      expect(draft().text).toBe("");
      edit("next");
      expect(draft().updatedAt).toBeGreaterThan(pending()!.draftUpdatedAt!);
      const upload=render().attachPastedImage(paste);
      const accept=async()=>{receipt.resolve({status:"accepted"});await send;};
      const finish=async()=>{file.resolve(uploaded("new"));await upload;};
      await (acceptFirst?accept():finish());
      expect(render().canSubmit).toBe(false);
      await render().handleSend("send");
      await (acceptFirst?finish():accept());
      expect(mock.api.sendMessage).toHaveBeenCalledOnce();
      expect(mock.api.sendMessage.mock.calls[0]![1]).toMatchObject({text:"original",artifactIds:["old"]});
      expect(draft()).toMatchObject({text:"next",artifactIds:["new"]});
      expect(pending()).toBeNull();
      expect(render().canSubmit).toBe(true);
    }finally{clock.mockRestore();}
  });

  it.each(["uncertain","rejected"])("restores %s alongside edits made before confirmation",async status=>{
    const {render,edit,draft,pending,data}=await fixture();
    edit("original",["a"]);
    mock.api.sendMessage.mockResolvedValueOnce({status});
    await render().handleSend("send");
    edit("next",["a","b"]);
    expect(render()).toMatchObject({editable:true,canSubmit:false});
    render().restorePendingToDraft(pending()!);
    if(status==="uncertain"){
      expect(pending()).not.toBeNull();
      edit("latest",["a","b"]);
      mock.alert.mock.calls[0]![2][1].onPress();
    }
    await vi.waitFor(()=>expect(pending()).toBeNull());
    expect(draft()).toMatchObject({text:"original\n\n"+(status==="uncertain"?"latest":"next"),artifactIds:["a","b"]});
    expect(JSON.parse(data.get("nexus.draft.s::c")!)).toEqual(draft());
  });

  it("reconciles an uncertain send without resubmitting or clearing a new draft",async()=>{
    const {render,edit,draft,pending}=await fixture();
    edit("original");
    mock.api.sendMessage.mockResolvedValueOnce({status:"uncertain"});
    await render().handleSend("send");
    edit("next",["file"]);
    render().restorePendingToDraft(pending()!);
    const confirmRestore=mock.alert.mock.calls[0]![2][1].onPress;
    mock.api.getSendRequest.mockResolvedValueOnce({status:"accepted"});
    await render().handleCheckPendingDelivery();
    confirmRestore(); // A late confirmation must not restore an accepted request.
    expect(mock.api.sendMessage).toHaveBeenCalledOnce();
    expect(pending()).toBeNull();
    expect(draft()).toMatchObject({text:"next",artifactIds:["file"]});
  });

  it("retries the original queue registration without consuming the next input",async()=>{
    const {render,edit,draft,pending}=await fixture();
    const running:ConversationSnapshot={...snapshot,queue:{items:[],paused:false,pauseReason:null,revision:1},
      turns:[{current:true,status:"running",backendKind:"codex",conversationId:"c",backendSessionId:"session",turnId:"turn",updatedAt:"2026-01-01"}]};
    edit("queued",["a"]);
    mock.api.enqueueInput.mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce({queue:running.queue});
    await render({snapshot:running}).handleSend("queue");
    expect(pending()?.status).toBe("uncertain");
    edit("next",["b"]);
    await render({snapshot:running}).retryPendingQueue();
    expect(mock.api.enqueueInput).toHaveBeenCalledTimes(2);
    expect(mock.api.enqueueInput.mock.calls[1]).toEqual(mock.api.enqueueInput.mock.calls[0]);
    expect(pending()).toBeNull();
    expect(draft()).toMatchObject({text:"next",artifactIds:["b"]});
  });
});
