import { expect, it, vi } from "vitest";
import { OpencodeClient } from "../../src/backends/opencode/client.js";

function fixture() {
  let bound = true;
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {},
    resolveSessionBinding: () => bound ? {threadId: "session", directory: "/tmp"} : null,
    resolveSessionDirectory: () => "/tmp", rememberSessionBinding: () => {},
    forgetSessionBinding: () => { bound = false; } });
  const internal = client as any;
  internal.ensureStarted = vi.fn(async () => {});
  internal.ensureEventLoop = vi.fn();
  internal.scheduleTurnNoEventWatchdog = vi.fn();
  internal.isSessionIdle = vi.fn(async () => true);
  internal.getSession = vi.fn(async () => ({id:"session",directory:"/tmp"}));
  const send = (overrides?: {model:string}, beforeDispatch?:()=>void) =>
    client.sendUserMessage({workspaceId:"default",conversationId:"c",message:"admitted",...(overrides?{overrides}:{}),...(beforeDispatch?{beforeDispatch}:{})});
  return {client,internal,send};
}

it("does not submit a prompt when reset happens during its model switch", async () => {
  const {client, internal, send} = fixture();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  try {
    const request = vi.fn(async (url: string) => { if (url.endsWith("/model")) await blocked; return {}; });
    internal.request = request;
    const rejected = expect(send({model:"provider/model"})).rejects.toMatchObject({name:"BackendMessageNotSentError"});
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    client.clearConversationBinding({workspaceId:"default",conversationId:"c"});
    release();
    await rejected;
    expect(request.mock.calls.some(([url])=>url.endsWith("/prompt"))).toBe(false);
  } finally { release(); await client.close(); }
});

it("forks a native v2 session and retains its working directory", async () => {
  const {client, internal} = fixture();
  try {
    internal.request = vi.fn(async () => ({id:"forked",location:{directory:"/tmp/fork-directory"}}));
    await expect(client.forkThread({sourceThreadId:"session"})).resolves.toEqual({threadId:"forked",directory:"/tmp/fork-directory"});
    expect(internal.request).toHaveBeenCalledWith("/session/session/fork",{method:"POST",json:{}});
  } finally { await client.close(); }
});

it("checks a Goal dispatch guard after model switch and before native prompt", async () => {
  const {client,internal,send} = fixture();
  try {
    internal.request = vi.fn(async () => ({}));
    await expect(send({model:"provider/model"},()=>{throw new Error("Goal is paused");})).rejects.toMatchObject({
      name:"BackendMessageNotSentError",message:"Goal is paused"
    });
    expect(internal.request.mock.calls.map(([url]:[string])=>url)).toEqual(["/session/session/model"]);
  } finally { await client.close(); }
});

it.each(["reset","pause"])("checks %s again after request startup and before HTTP dispatch", async action => {
  const {client,internal} = fixture();
  let release!: () => void;
  let active=true;
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  try {
    internal.ensureStarted=vi.fn(async()=>blocked);
    internal.fetchOpencode=vi.fn();
    const sent=internal.submitPromptWithReceipt("session","continue","turn",0,()=>{if(!active)throw new Error("Goal is paused");});
    if(action==="reset")client.clearConversationBinding({workspaceId:"default",conversationId:"c"});
    else active=false;
    release();
    await expect(sent).rejects.toMatchObject({name:"BackendMessageNotSentError"});
    expect(internal.fetchOpencode).not.toHaveBeenCalled();
  } finally {release();await client.close();}
});

it("treats model preflight failure as definitely unsent",async()=>{
  const {client,internal,send}=fixture();
  try{
    internal.request=vi.fn(async()=>{throw new Error("model unavailable");});
    await expect(send({model:"provider/model"})).rejects.toMatchObject({name:"BackendMessageNotSentError"});
    expect(internal.request.mock.calls.map(([url]:[string])=>url)).toEqual(["/session/session/model"]);
    expect(internal.sessionState.get("session").activeTurnId).toBeNull();
  }finally{await client.close();}
});
