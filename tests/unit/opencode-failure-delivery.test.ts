import { expect, it } from "vitest";
import { OpencodeClient } from "../../src/backends/opencode/client.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

it("persists OpenCode fatal errors once with a failed native turn", async () => {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  const key = { workspaceId: "default", threadId: "session", turnId: "turn" };
  const conversationId = "conv_failure";
  const identity = {workspaceId:key.workspaceId, conversationId, actorId:"test", requestId:"r"};
  store.conversations.reserveSend({...identity,requestHash:"hash"});
  store.conversations.acceptedSend({...identity,origin:"human",inputKey:"test:r",text:"Question",backendKind:"opencode",
    backendSessionId:key.threadId,turnId:key.turnId,mode:"start"});
  const projector = new ConversationEventProjector(store, "default", "/tmp");
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/tmp", env: {},
    resolveSessionBinding: () => null, resolveSessionDirectory: () => "/tmp",
    rememberSessionBinding: () => {}, forgetSessionBinding: () => {},
    onStreamEvent: event => projector.onBackendEvent({backend:"opencode",...event}),
    onLifecycleEvent: event => {
      if (event.eventType === "backend.opencode.turn_failed") {
        store.addOpencodeBackendEvent({ ...key, conversationId, ...event });
      }
      projector.onBackendEvent({backend:"opencode",method:event.eventType,payloadJson:event.payloadJson});
    }
  });
  try {
    const internal = client as any;
    internal.sessionState.set(key.threadId, { workspaceId: key.workspaceId, conversationId,
      activeTurnId: key.turnId, directory: "/tmp" });
    projector.onBackendEvent({backend:"opencode",method:"backend.opencode.turn_started",payloadJson:JSON.stringify(key)});
    const event = (type:string,data:Record<string,unknown>) =>
      internal.handleSseFrame("data: " + JSON.stringify({type,data}) + "\n\n");
    event("session.text.delta",{sessionID:key.threadId,assistantMessageID:"answer",delta:"Interrupted "});
    event("session.text.delta",{sessionID:key.threadId,assistantMessageID:"answer",delta:"draft"});
    expect(store.conversations.listMessages(key.workspaceId,conversationId,10).at(-1)).toMatchObject({phase:"streaming"});
    event("session.execution.failed",{sessionID:key.threadId,error:{message:"free usage exceeded"}});
    expect(store.conversations.listMessages(key.workspaceId, conversationId, 10).filter(m => m.kind === "assistant"))
      .toMatchObject([{text:"Interrupted draft",phase:"partial",committedSeq:expect.any(Number)},
        {text:"opencode error: free usage exceeded",phase:"final",execution:{itemId:"failure"}}]);
    const [failure] = store.listOpencodeBackendEvents({ ...key, eventType:"backend.opencode.turn_failed" });
    expect(JSON.parse(failure!.payloadJson)).toEqual({ ...key, conversationId, quotaExceeded: true });
    expect(store.getUsageAnalyticsSummary({ range: "all" }).recovery)
      .toMatchObject([{ conversationId, backend: "opencode", status: "quota_stopped" }]);
    expect(store.conversations.listTurns(key.workspaceId, conversationId, 10)[0]?.status).toBe("failed");
  } finally { await client.close(); store.close(); }
});
