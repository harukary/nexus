import { describe, expect, it, vi } from "vitest";
import { parseServerTimestamp, stripMarkdownPreview } from "@nexus/client/time";
import { isCurrentCredentialEpoch } from "../src/state/credentialGuard";

// localStore persists through AsyncStorage; the native module is not available under Node.
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
    getAllKeys: vi.fn(async () => []),
    multiGet: vi.fn(async () => [])
  }
}));

import {
  NexusApiClient,
  NexusApiError,
  bytesToBase64,
  normalizeUnifiedUsage,
  validateServerOrigin
} from "@nexus/client/client";
import { parsePairingQrPayload } from "@nexus/client/pairing";
import { ConversationSseClient, SseLineParser, type SseConnectionState } from "@nexus/client/sse";
import {
  createPendingSend,
  parsePersistedPendingSend,
  transitionPendingSend
} from "../src/state/localStore";

describe("Mobile API client, QR pairing parser, and SSE parser", () => {
  it("parses valid QR pairing JSON and rejects HTTP URLs or malformed payloads", () => {
    const valid = parsePairingQrPayload(
      JSON.stringify({
        v: 1,
        type: "nexus-pair",
        serverId: "srv_1234",
        origin: "https://host.tail.ts.net:8445/",
        code: "secret-once-code"
      })
    );
    expect(valid).toEqual({
      v: 1,
      type: "nexus-pair",
      serverId: "srv_1234",
      origin: "https://host.tail.ts.net:8445",
      code: "secret-once-code"
    });

    // Must reject token-bearing HTTP URLs
    expect(parsePairingQrPayload("https://host.tail.ts.net/pair?code=abc")).toBeNull();
    expect(parsePairingQrPayload("http://remote-non-https.example.com")).toBeNull();
    expect(parsePairingQrPayload("{not-json")).toBeNull();
  });

  it("enforces HTTPS origin validation and triggers onUnauthorized on 401", async () => {
    expect(() => validateServerOrigin("http://evil.example.com")).toThrow(NexusApiError);
    expect(validateServerOrigin("https://host.tail.ts.net:8445/")).toBe("https://host.tail.ts.net:8445");

    const onUnauthorized = vi.fn();
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_revoked",
      onUnauthorized,
      fetchImpl: mockFetch as unknown as typeof fetch
    });

    await expect(client.getClientInfo()).rejects.toMatchObject({ kind: "unauthenticated", statusCode: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("rejects redirects rather than forwarding Bearer tokens across origins", async () => {
    const mockFetch = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "https://other.example.com" } })
    );
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      fetchImpl: mockFetch as unknown as typeof fetch
    });

    await expect(client.getClientInfo()).rejects.toMatchObject({
      kind: "tls",
      code: "redirect_blocked"
    });
  });

  it("reads and confirms provider permissions only on the selected host",async()=>{
    const fetchMock=vi.fn(async (_url:string,_init?:RequestInit)=>new Response(JSON.stringify({backend:"antigravity",revision:"fixture-revision",fields:[],note:"",restartRequired:false}),{status:200}));
    const host=new NexusApiClient({origin:"https://mini.example.test",token:"fixture",fetchImpl:fetchMock as unknown as typeof fetch});
    const view=await host.getProviderPermissions("antigravity");
    await host.updateProviderPermissions("antigravity",view.revision,{approvalPolicy:"on-request",terminalSandbox:"on"});
    expect(fetchMock.mock.calls.map(([url,init])=>[url,init?.method])).toEqual([
      ["https://mini.example.test/api/provider-management/antigravity/permissions","GET"],
      ["https://mini.example.test/api/provider-management/antigravity/permissions","PUT"]
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({revision:"fixture-revision",changes:{approvalPolicy:"on-request",terminalSandbox:"on"},confirm:true});
  });

  it("sends OpenCode API keys only in the selected HTTPS host login request body",async()=>{
    const fetchMock=vi.fn(async (_url:string,_init?:RequestInit)=>new Response(JSON.stringify({id:"op-fixture",state:"running"}),{status:202}));
    const host=new NexusApiClient({origin:"https://mini.example.test",token:"fixture",fetchImpl:fetchMock as unknown as typeof fetch});
    await host.startProviderOperation("opencode","login",{integrationId:"opencode",methodId:"key"},"fixture-key");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://mini.example.test/api/provider-management/opencode/operations");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({method:"POST",redirect:"manual"});
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({action:"login",selection:{integrationId:"opencode",methodId:"key"},apiKey:"fixture-key"});
  });

  it("requests exact input identities and bounded forward history using the Thread-scoped API",async()=>{
    const fetchMock=vi.fn(async (_url:string,_init?:RequestInit)=>new Response(JSON.stringify({messageId:42}),{status:200}));
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl:fetchMock as unknown as typeof fetch});
    const controller=new AbortController();
    expect(await client.getInputTarget("thread/id",{},controller.signal)).toEqual({messageId:42});
    await client.getInputTarget("thread/id",{before:42});
    await client.getInputTarget("thread/id",{after:42});
    await client.getMessages("thread/id",{around:42,limit:50});
    await client.getMessages("thread/id",{after:42,limit:50});
    expect(fetchMock.mock.calls.map(([url])=>url)).toEqual([
      "https://host.test/api/conversations/thread%2Fid/input-target",
      "https://host.test/api/conversations/thread%2Fid/input-target?before=42",
      "https://host.test/api/conversations/thread%2Fid/input-target?after=42",
      "https://host.test/api/conversations/thread%2Fid/messages?limit=50&around=42",
      "https://host.test/api/conversations/thread%2Fid/messages?limit=50&after=42"
    ]);
  });

  it("uses canonical endpoints for unassigned threads, Goal actions and interaction history",async()=>{
    const fetchMock=vi.fn(async (_url:string,_init?:RequestInit)=>new Response(JSON.stringify({interactions:[],nextCursor:null}),{status:200}));
    const client=new NexusApiClient({origin:"https://host.tail.ts.net",token:"nx_dev_valid",fetchImpl:fetchMock as unknown as typeof fetch});
    await client.createConversation({title:"No project"});
    await client.goalAction({action:"start",conversationId:"thread",objective:"Finish QA"});
    await client.goalAction({action:"pause",conversationId:"thread"});
    await client.goalAction({action:"resume",conversationId:"thread"});
    await client.goalAction({action:"cancel",conversationId:"thread"});
    await client.getInteractionHistory("thread/id",{kind:"question",before:"cursor/1",limit:20});
    const calls=fetchMock.mock.calls.map(([url,init])=>({url:new URL(url).pathname+new URL(url).search,body:init?.body?JSON.parse(String(init.body)):undefined}));
    expect(calls).toEqual([
      {url:"/api/conversations",body:{title:"No project"}},
      {url:"/api/goals/current",body:{action:"start",conversationId:"thread",objective:"Finish QA"}},
      {url:"/api/goals/current",body:{action:"pause",conversationId:"thread"}},
      {url:"/api/goals/current",body:{action:"resume",conversationId:"thread"}},
      {url:"/api/goals/current",body:{action:"cancel",conversationId:"thread"}},
      {url:"/api/conversations/thread%2Fid/interactions/history?kind=question&limit=20&before=cursor%2F1",body:undefined}
    ]);
  });

  it("uses narrow host-scoped endpoints for shared Skill and MCP settings", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => new Response(JSON.stringify(
      init?.method === "GET"
        ? { configuredBackends: [], constraints: {}, skills: { revision: "a".repeat(64), items: [] }, mcp: { revision: "b".repeat(64), items: [] } }
        : { lifecycle: { saved: true, published: true, runtime: {} }, current: {} }
    ), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net",
      token: "nx_dev_valid",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await client.getSharedContextSettings();
    await client.updateSharedSkill("skill_review", { expectedRevision: "a".repeat(64), mode: "manual" });
    const id="mcp_"+"c".repeat(32);
    await client.updateSharedMcp(id, { expectedRevision: "b".repeat(64), enabled: false });
    await client.updateMcpBinding(id,"codex",{expectedRevision:"b".repeat(64),enabled:false});
    await client.updateMcpBackend("antigravity",{expectedRevision:"b".repeat(64),enabled:false});
    const nativeId="native_"+"e".repeat(32);
    await client.updateNativeMcp(nativeId,{expectedRevision:"d".repeat(64),enabled:true,coexistenceRevision:"d".repeat(64)});
    await client.getSharedContextSettings(undefined,true);

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["https://host.tail.ts.net/api/context/shared", "GET"],
      ["https://host.tail.ts.net/api/context/shared/skills/skill_review", "PATCH"],
      ["https://host.tail.ts.net/api/mcp/connections/"+id,"PATCH"],
      ["https://host.tail.ts.net/api/mcp/connections/"+id+"/bindings/codex","PATCH"],
      ["https://host.tail.ts.net/api/mcp/backends/antigravity","PATCH"],
      ["https://host.tail.ts.net/api/mcp/native/"+nativeId,"PATCH"],
      ["https://host.tail.ts.net/api/context/shared?mcpRuntime=true","GET"],
    ]);
    const payloads = fetchMock.mock.calls.filter(([,init])=>init?.method==="PATCH").map(([, init]) => JSON.parse(String(init?.body)));
    expect(payloads).toEqual([
      { expectedRevision: "a".repeat(64), mode: "manual" },
      { expectedRevision: "b".repeat(64), enabled: false },
      { expectedRevision: "b".repeat(64), enabled: false },
      { expectedRevision: "b".repeat(64), enabled: false },
      { expectedRevision:"d".repeat(64),enabled:true,coexistenceRevision:"d".repeat(64) },
    ]);
  });

  it("incrementally parses chunked SSE streams including heartbeats and multiline data", () => {
    const parser = new SseLineParser();
    expect(parser.push(": heartbeat\n\nid: 42\nevent: message.upserted\ndata: {\"seq\":42")).toEqual([]);
    const frames = parser.push(",\"type\":\"message.upserted\"}\n\n");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      id: "42",
      event: "message.upserted",
      data: "{\"seq\":42,\"type\":\"message.upserted\"}"
    });
  });
});

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

describe("validateServerOrigin", () => {
  it("normalizes HTTPS origins and strips paths and trailing slashes", () => {
    expect(validateServerOrigin("  https://host.tail.ts.net:8445///  ")).toBe("https://host.tail.ts.net:8445");
    expect(validateServerOrigin("https://host.example.com/some/path")).toBe("https://host.example.com");
  });

  it("rejects plain HTTP unless it is loopback with explicit opt-in", () => {
    expect(() => validateServerOrigin("http://127.0.0.1:8445")).toThrow(NexusApiError);
    expect(validateServerOrigin("http://127.0.0.1:8445", { allowLoopbackHttp: true })).toBe("http://127.0.0.1:8445");
    expect(validateServerOrigin("http://localhost:8445", { allowLoopbackHttp: true })).toBe("http://localhost:8445");
    expect(thrownBy(() => validateServerOrigin("http://192.168.1.20:8445", { allowLoopbackHttp: true }))).toMatchObject({
      kind: "tls"
    });
  });

  it("rejects malformed URLs and embedded credentials", () => {
    expect(thrownBy(() => validateServerOrigin("not a url"))).toMatchObject({ kind: "validation" });
    expect(thrownBy(() => validateServerOrigin("https://user:pass@host.example.com"))).toMatchObject({
      kind: "validation"
    });
  });
});

describe("ConversationSseClient redirect handling", () => {
  it("accepts an explicit cursor reset and resumes receiving updates even after a database reset",async()=>{
    const first={seq:2,conversationId:"conv_1",type:"sync.reset_required",payload:{},createdAt:"2026-01-01"};
    const second={...first,seq:3,type:"message.upserted"};
    const body=[first,second].map(e=>"data: "+JSON.stringify(e)+"\n\n").join("");
    const onEvent=vi.fn();
    const client=new ConversationSseClient({
      origin:"https://host.tail.ts.net:8445",token:"nx_dev_valid",conversationId:"conv_1",initialSeq:100,
      onEvent,onStateChange:vi.fn(),fetchImpl:(async()=>new Response(body,{status:200})) as typeof fetch
    });
    try {
      client.start();
      await vi.waitFor(()=>expect(onEvent.mock.calls.map(([event])=>event)).toEqual([first,second]));
    } finally{client.close();}
  });

  it("requests redirect: manual and stops on 3xx without re-sending credentials", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: "https://evil.example.com/steal" } })
    );
    const states: SseConnectionState[] = [];
    const onSecurityError = vi.fn();
    const onUnauthorized = vi.fn();
    const client = new ConversationSseClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      conversationId: "conv_1",
      initialSeq: 7,
      onEvent: vi.fn(),
      onStateChange: (s) => states.push(s),
      onUnauthorized,
      onSecurityError,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    client.start();
    await vi.waitFor(() => expect(onSecurityError).toHaveBeenCalledWith(302));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://host.tail.ts.net:8445/api/conversations/conv_1/stream?after=7");
    expect(init?.redirect).toBe("manual");
    expect(states).toContain("offline");
    expect(onUnauthorized).not.toHaveBeenCalled();

    // No reconnect loop toward the redirect target.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("treats opaque redirect responses as security failures too", async () => {
    const opaque = { type: "opaqueredirect", status: 0, ok: false, body: null } as unknown as Response;
    const fetchMock = vi.fn(async () => opaque);
    const onSecurityError = vi.fn();
    const client = new ConversationSseClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      conversationId: "conv_2",
      initialSeq: 0,
      onEvent: vi.fn(),
      onStateChange: vi.fn(),
      onSecurityError,
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    client.start();
    await vi.waitFor(() => expect(onSecurityError).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Pending send state machine", () => {
  it("creates a reserved record and transitions without losing the request id or content", () => {
    const record = createPendingSend({
      clientRequestId: "mob_1",
      text: "hello",
      fileRefs: [{ rootId: "primary", path: "src/a.ts", startLine: 3 }]
    });
    expect(record).toMatchObject({
      clientRequestId: "mob_1",
      text: "hello",
      artifactIds: [],
      status: "reserved"
    });

    const uncertain = transitionPendingSend(record, "uncertain", "timeout");
    expect(uncertain).toMatchObject({
      clientRequestId: "mob_1",
      text: "hello",
      status: "uncertain",
      errorMessage: "timeout"
    });
    expect(uncertain.fileRefs).toEqual(record.fileRefs);
    // Original record is not mutated.
    expect(record.status).toBe("reserved");

    const rejected = transitionPendingSend(uncertain, "rejected");
    expect(rejected.status).toBe("rejected");
    expect(rejected.errorMessage).toBe("timeout");
  });

  it("validates persisted pending records read back from storage", () => {
    const record = transitionPendingSend(createPendingSend({ clientRequestId: "mob_2", text: "x" }), "uncertain");
    expect(parsePersistedPendingSend(JSON.stringify(record))).toEqual(record);
    expect(parsePersistedPendingSend(JSON.stringify({ ...record, status: "bogus" }))).toBeNull();
    expect(parsePersistedPendingSend(JSON.stringify({ ...record, clientRequestId: 5 }))).toBeNull();
    expect(parsePersistedPendingSend("{broken")).toBeNull();
    expect(parsePersistedPendingSend(null)).toBeNull();
  });
});

describe("Authenticated binary and usage helpers", () => {
  it("encodes bytes to base64 identically to Node's Buffer", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 100, 9000]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + 11) & 0xff);
      expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
  });

  it("refuses to send the token to a different origin and rejects redirects", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 302 }));
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    await expect(client.fetchAuthenticatedBinary("https://cdn.example.com/a.png")).rejects.toMatchObject({
      kind: "forbidden"
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(client.fetchAuthenticatedBinary("/api/artifacts/a1/content")).rejects.toMatchObject({
      kind: "tls",
      code: "redirect_blocked"
    });
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("returns bytes without a base64-expanded copy for same-origin content", async () => {
    const fetchMock = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } })
    );
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    await expect(client.fetchAuthenticatedBinary("/api/artifacts/a1/content")).resolves.toMatchObject({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
      sizeBytes: 3
    });
  });

  it("cancels oversized binary responses immediately when content-length exceeds maxBytes", async () => {
    const cancel = vi.fn(async () => undefined);
    const stream = new ReadableStream({
      start() {
        // Keep open until cancelled.
      },
      cancel
    });
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "image/png", "content-length": String(5 * 1024 * 1024) }
        })
    );
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    await expect(
      client.fetchAuthenticatedBinary("/api/projects/p1/files/download?path=icon.png", { maxBytes: 2 * 1024 * 1024 })
    ).rejects.toMatchObject({
      kind: "limit",
      code: "too_large"
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal | undefined;
    expect(signal?.aborted).toBe(true);
  });

  it("defaults listProjects to view=summary and exposes getProjectIconUrl", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ projects: [], deviceProjectRoots: [] }), { status: 200 })
    );
    const client = new NexusApiClient({
      origin: "https://host.tail.ts.net:8445",
      token: "nx_dev_valid",
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    await client.listProjects();
    await client.listProjects(undefined, { view: "full", q: "demo" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://host.tail.ts.net:8445/api/projects?view=summary");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://host.tail.ts.net:8445/api/projects?view=full&q=demo");
    expect(client.getProjectIconUrl("my/proj", "assets/icon.png")).toBe(
      "https://host.tail.ts.net:8445/api/projects/my%2Fproj/icon?v=assets%2Ficon.png"
    );
  });

  it("normalizes unified usage into the fixed backend order with explicit unavailable entries", () => {
    const result = normalizeUnifiedUsage(
      {
        fetchedAt: "2026-12-01T00:00:00.000Z",
        backends: [
          { backend: "claude", windows: [{ label: "5h", usedPercent: 42, resetsAt: "2026-12-01T05:00:00.000Z" }] },
          { backend: "codex", available: false, error: "not_supported" }
        ]
      },
      ["codex", "claude", "antigravity", "opencode"]
    );
    expect(result.backends.map((b) => b.backend)).toEqual(["codex", "claude", "antigravity", "opencode"]);
    expect(result.backends[0]).toMatchObject({ available: false, error: "not_supported" });
    expect(result.backends[1]).toMatchObject({
      available: true,
      windows: [{ label: "5h", usedPercent: 42, resetsAt: "2026-12-01T05:00:00.000Z" }]
    });
    expect(result.backends[2]).toMatchObject({ available: false, error: "not_reported" });
  });

  it("parses SQLite UTC timestamps as UTC and strips Markdown prefixes in previews", () => {
    const sqliteDate = parseServerTimestamp("2026-12-02 08:51:00");
    const isoDate = parseServerTimestamp("2026-12-02T08:51:00Z");
    expect(sqliteDate.getTime()).toBe(isoDate.getTime());
    expect(stripMarkdownPreview("## Contrast & **Token** `Audit`\nNext line")).toBe("Contrast & Token Audit Next line");
  });

  it("ignores delayed 401 callbacks from superseded credential epochs on the same serverId", () => {
    expect(
      isCurrentCredentialEpoch({
        activeServerId: "srv_1",
        activeEpoch: 2,
        targetServerId: "srv_1",
        targetEpoch: 1
      })
    ).toBe(false);
    expect(
      isCurrentCredentialEpoch({
        activeServerId: "srv_1",
        activeEpoch: 2,
        targetServerId: "srv_1",
        targetEpoch: 2
      })
    ).toBe(true);
    expect(
      isCurrentCredentialEpoch({
        activeServerId: "srv_2",
        activeEpoch: 2,
        targetServerId: "srv_1",
        targetEpoch: 2
      })
    ).toBe(false);
  });
});
