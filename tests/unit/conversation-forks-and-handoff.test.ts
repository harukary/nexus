import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, afterEach, vi } from "vitest";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";
import { buildContextHandoff, composeBackendPromptWithHandoff } from "../../src/conversations/handoff.js";
import { ConversationService } from "../../src/conversations/service.js";
import { ConversationForkService } from "../../src/conversations/fork-service.js";
import { createBackendConversationForwarder } from "../../src/conversations/backend-forwarder.js";
import type { AgentBackendPort, BackendKind } from "../../src/backends/port.js";

const tempDirs: string[] = [];

function createTempStore(): { store: SqliteStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stage1-"));
  tempDirs.push(dir);
  const store = new SqliteStore(path.join(dir, "test.sqlite"));
  applyTestMigrations(store);
  return { store, dir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Stage 1: Context Handoff, Forks, Attributes, and Execution Head", () => {
  it("shares immutable bodies across committed revisions and repeated nested forks", () => {
    const {store,dir}=createTempStore();
    const db=new DatabaseSync(path.join(dir,"test.sqlite"));
    try {
      const repo=store.conversations;
      const ws="default", parent="body-parent";
      const identity={workspaceId:ws,conversationId:parent,actorId:"operator",requestId:"request"};
      repo.reserveSend({...identity,requestHash:"hash"});
      repo.acceptedSend({...identity,origin:"human",inputKey:"api:request",text:"Question",
        backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});
      const text="Unique long answer ".repeat(4096);
      const put=(value:string,sourceKey:string,phase="final")=>repo.upsertOutput({
        workspaceId:ws,conversationId:parent,generation:0,backendKind:"codex",backendSessionId:"native",turnId:"turn",
        itemKey:"answer",phase,text:value,mediaUrls:[],sourceKey
      });
      put("Partial","delta","delta");
      put(text,"final");
      const atFirst=repo.latestSeq(ws,parent);
      put(text+" revised","revision");
      const makeFork=(sourceConversationId:string,expectedSeq:number,clientRequestId:string)=>repo.createFork({
        workspaceId:ws,sourceConversationId,sourceGeneration:0,boundary:{kind:"latest",expectedSeq},
        intent:{kind:"fork"},forkMode:"context_handoff",handoffMeta:null,actorId:"operator",clientRequestId
      }).conversation.conversationId;
      let child=makeFork(parent,atFirst,"child");
      for(let i=0;i<12;i++)child=makeFork(child,repo.latestSeq(ws,child),"nested-"+i);
      expect(repo.listMessages(ws,child,20).map(m=>m.text)).toEqual(["Question",text]);
      expect(repo.listMessages(ws,child,20).at(-1)).toMatchObject({turnId:null,execution:{backendKind:"codex",backendSessionId:"native",turnId:"turn"}});
      expect(repo.listMessages(ws,parent,20).at(-1)?.text).toBe(text+" revised");
      expect(repo.listFiltered({workspaceId:ws,limit:30,q:"Unique long answer"}).items).toHaveLength(14);
      const sizes=db.prepare("SELECT COUNT(*) AS count, SUM(length(text)) AS chars FROM conversation_message_bodies").get();
      expect(sizes).toMatchObject({count:3,chars:"Question".length+text.length+(text+" revised").length});
      expect(db.prepare("SELECT COUNT(*) AS count FROM conversation_messages WHERE body_id IS NOT NULL AND draft_text != ''").get()).toMatchObject({count:0});
      expect(db.prepare("SELECT COUNT(DISTINCT body_id) AS count FROM conversation_message_snapshots").get()).toMatchObject({count:3});
      // Removing a source's history memberships must not destroy independently referenced bodies.
      store.migrate("DELETE FROM conversation_message_snapshots WHERE conversation_id='body-parent'; DELETE FROM conversation_messages WHERE conversation_id='body-parent';");
      expect(repo.listMessages(ws,child,20).map(m=>m.text)).toEqual(["Question",text]);
      expect(()=>db.exec("DELETE FROM conversation_message_bodies")).toThrow(/FOREIGN KEY/);
    } finally {db.close();store.close();}
  });

  it("builds deterministic quoted Context Handoff excluding streaming/internal messages and truncating cleanly", () => {
    const messages = [
      {
        messageId: 1,
        conversationId: "c1",
        generation: 0,
        turnId: "t1",
        direction: "inbound" as const,
        kind: "user",
        phase: "final",
        text: "Initial architecture requirement: keep API stateless.",
        mediaUrls: [],
        fileRefs: [{ rootId: "primary", path: "src/app.ts", startLine: 10, endLine: 20 }],
        artifactIds: [],
        sourceConversationId: null,
        sourceMessageId: null,
        sourceWorkTarget: null,
        inputBoundarySeq: null,
        committedSeq: 1,
        revision: 1,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z"
      },
      {
        messageId: 2,
        conversationId: "c1",
        generation: 0,
        turnId: "t1",
        direction: "outbound" as const,
        kind: "reasoning",
        phase: "final",
        text: "SECRET INTERNAL THOUGHT SHOULD NOT APPEAR",
        mediaUrls: [],
        fileRefs: [],
        artifactIds: [],
        sourceConversationId: null,
        sourceMessageId: null,
        sourceWorkTarget: null,
        inputBoundarySeq: null,
        committedSeq: 2,
        revision: 1,
        createdAt: "2026-12-01T00:00:01Z",
        updatedAt: "2026-12-01T00:00:01Z"
      },
      {
        messageId: 3,
        conversationId: "c1",
        generation: 0,
        turnId: "t1",
        direction: "outbound" as const,
        kind: "assistant",
        phase: "delta",
        text: "UNCOMMITTED STREAMING CHUNK",
        mediaUrls: [],
        fileRefs: [],
        artifactIds: [],
        sourceConversationId: null,
        sourceMessageId: null,
        sourceWorkTarget: null,
        inputBoundarySeq: null,
        committedSeq: null,
        revision: 1,
        createdAt: "2026-12-01T00:00:02Z",
        updatedAt: "2026-12-01T00:00:02Z"
      },
      {
        messageId: 4,
        conversationId: "c1",
        generation: 0,
        turnId: "t1",
        direction: "outbound" as const,
        kind: "assistant",
        phase: "final",
        text: "Understood. Stateless API verified.",
        mediaUrls: [],
        fileRefs: [],
        artifactIds: ["art_1"],
        sourceConversationId: null,
        sourceMessageId: null,
        sourceWorkTarget: null,
        inputBoundarySeq: null,
        committedSeq: 3,
        revision: 1,
        createdAt: "2026-12-01T00:00:03Z",
        updatedAt: "2026-12-01T00:00:03Z"
      }
    ];

    const result = buildContextHandoff({ messages, sourceConversationId: "c1" });
    expect(result.meta.fidelity).toBe("full");
    expect(result.meta.includedMessages).toBe(2);
    expect(result.meta.omittedMessages).toBe(0);
    expect(result.handoffText).toContain("<quoted_conversation_history>");
    expect(result.handoffText).toContain("src/app.ts:L10-L20");
    expect(result.handoffText).toContain("artifacts(art_1)");
    expect(result.handoffText).not.toContain("SECRET INTERNAL THOUGHT");
    expect(result.handoffText).not.toContain("UNCOMMITTED STREAMING CHUNK");

    const prompt = composeBackendPromptWithHandoff(result.handoffText, "Next instruction");
    expect(prompt.endsWith("Next instruction")).toBe(true);
  });

  it("forks at beforeInput and afterMessage boundaries without leaking post-boundary messages or parent native bindings", () => {
    const { store } = createTempStore();
    const repo = store.conversations;
    repo.ensure("default", "parent-1");
    repo.reserveSend({
      workspaceId: "default",
      conversationId: "parent-1",
      actorId: "actor-1",
      requestId: "req-1",
      requestHash: "h1"
    });
    const m1 = repo.acceptedSend({
      workspaceId: "default",
      conversationId: "parent-1",
      actorId: "actor-1",
      requestId: "req-1",
      origin: "human",
      inputKey: "k1",
      text: "First prompt",
      backendKind: "codex",
      backendSessionId: "native-codex-1",
      turnId: "turn-1",
      mode: "start"
    });
    const m2 = repo.upsertOutput({
      workspaceId: "default",
      conversationId: "parent-1",
      generation: 0,
      backendKind:"codex",backendSessionId: "native-codex-1",
      turnId: "turn-1",
      itemKey: "out-1",
      phase: "final",
      text: "First answer",
      mediaUrls: [],
      sourceKey: "src-out-1"
    })!;
    repo.reserveSend({
      workspaceId: "default",
      conversationId: "parent-1",
      actorId: "actor-1",
      requestId: "req-2",
      requestHash: "h2"
    });
    const m3 = repo.acceptedSend({
      workspaceId: "default",
      conversationId: "parent-1",
      actorId: "actor-1",
      requestId: "req-2",
      origin: "human",
      inputKey: "k2",
      text: "Second prompt",
      backendKind: "codex",
      backendSessionId: "native-codex-1",
      turnId: "turn-2",
      mode: "start"
    });

    // Fork strictly before m3
    const forked = repo.createFork({
      workspaceId: "default",
      sourceConversationId: "parent-1",
      sourceGeneration: 0,
      boundary: { kind: "beforeInput", messageId: m3.messageId, revision: m3.revision },
      intent: { kind: "retry" },
      forkMode: "context_handoff",
      handoffMeta: { fidelity: "full" },
      actorId: "actor-1",
      clientRequestId: "fork-req-1"
    });

    expect(forked.replayed).toBe(false);
    expect(forked.copiedMessageCount).toBe(2);
    expect(forked.retryText).toBe("Second prompt");

    const childMessages = repo.listMessages("default", forked.conversation.conversationId, 50);
    expect(childMessages.map((m) => m.text)).toEqual(["First prompt", "First answer"]);
    expect(childMessages[0]?.sourceMessageId).toBe(m1.messageId);
    expect(childMessages[1]?.sourceMessageId).toBe(m2.messageId);

    // Child MUST NOT inherit parent's native session binding!
    expect(
      store.getBackendSession({
        workspaceId: "default",
        conversationId: forked.conversation.conversationId,
        backendKind: "codex"
      })
    ).toBeNull();

    // Idempotent replay with same clientRequestId returns same child
    const replay = repo.createFork({
      workspaceId: "default",
      sourceConversationId: "parent-1",
      sourceGeneration: 0,
      boundary: { kind: "beforeInput", messageId: m3.messageId, revision: m3.revision },
      intent: { kind: "retry" },
      forkMode: "context_handoff",
      handoffMeta: { fidelity: "full" },
      actorId: "actor-1",
      clientRequestId: "fork-req-1"
    });
    expect(replay.replayed).toBe(true);
    expect(replay.conversation.conversationId).toBe(forked.conversation.conversationId);

    // Same clientRequestId with different boundary throws conflict
    expect(() =>
      repo.createFork({
        workspaceId: "default",
        sourceConversationId: "parent-1",
        sourceGeneration: 0,
        boundary: { kind: "afterMessage", messageId: m2.messageId, revision: m2.revision },
        intent: { kind: "fork" },
        forkMode: "context_handoff",
        handoffMeta: null,
        actorId: "actor-1",
        clientRequestId: "fork-req-1"
      })
    ).toThrow("client_request_id_conflict");

    // Lineage check
    const branches = repo.listBranches("default", forked.conversation.conversationId);
    expect(branches.find((b) => b.relation === "parent")?.conversationId).toBe("parent-1");
    expect(branches.find((b) => b.relation === "self")?.conversationId).toBe(forked.conversation.conversationId);
  });

  it("enforces A -> B -> A execution head safety with Context Handoff while reusing A if B never executed", async () => {
    const { store } = createTempStore();
    const sentPayloads: Array<{ backend: BackendKind; message: string; clearedBefore: boolean }> = [];
    let activeBackend: BackendKind = "codex";
    let sessionSeq = 0;
    const clearedBackends = new Set<string>();

    const mockAgent = {
      getCapabilities: () => ({
        sessionFork: false,
        turnSteer: false,
        perTurnPermissions: true
      }),
      clearConversationBinding: ({ backend }: { backend?: BackendKind }) => {
        if (backend) clearedBackends.add(backend);
      },
      resumeConversation: async () => undefined,
      sendUserMessage: async (input: { backend?: BackendKind; message: string }) => {
        const backend = input.backend ?? "codex";
        sessionSeq += 1;
        sentPayloads.push({
          backend,
          message: input.message,
          clearedBefore: clearedBackends.has(backend)
        });
        clearedBackends.clear();
        return { threadId: `${backend}-sess-${sessionSeq}`, turnId: `turn-${sessionSeq}` };
      }
    } as unknown as AgentBackendPort;

    const forward = createBackendConversationForwarder({
      store,
      appServerClient: mockAgent,
      resolveBackendForConversation: ({ requestedBackend }) => requestedBackend ?? activeBackend,
      getExistingBackendSessionForConversation: ({ conversationId, backend }) => {
        const session = store.getBackendSession({ workspaceId: "default", conversationId, backendKind: backend });
        return session ? { threadId: session.backendSessionId } : null;
      },
      hasCompleteBackendSessionBinding: ({ binding }) => Boolean(binding?.threadId),
      isRecoverableBackendSessionError: () => false,
      scheduleMonitoringTurnExecution: () => undefined,
      logSystemEvent: () => undefined
    });

    const service = new ConversationService({
      store,
      workspaceId: "default",
      forward
    });

    const conv = service.create();
    // Backend switches require the previous head to be idle; each turn finishes before the next send.
    const completeRunningTurns = (): void => {
      for (const turn of store.conversations.listRunningTurnsForConversation("default", conv.conversationId)) {
        store.conversations.markTurn({
          workspaceId: "default",
          backendKind: turn.backendKind,
          backendSessionId: turn.backendSessionId,
          turnId: turn.turnId,
          status: "completed"
        });
      }
    };

    // Turn 1 on codex (A)
    await service.send({
      conversationId: conv.conversationId,
      actorId: "u1",
      clientRequestId: "r1",
      origin: "human",
      inputKey: "k1",
      message: "Message A1",
      backend: "codex"
    });
    completeRunningTurns();
    expect(store.conversations.get("default", conv.conversationId)?.executionHeadBackend).toBe("codex");

    // Switch setting A -> B -> A WITHOUT executing on B: next send on A reuses A without handoff!
    activeBackend = "claude";
    activeBackend = "codex";
    await service.send({
      conversationId: conv.conversationId,
      actorId: "u1",
      clientRequestId: "r2",
      origin: "human",
      inputKey: "k2",
      message: "Message A2",
      backend: "codex"
    });
    completeRunningTurns();
    expect(sentPayloads[1]?.message).toBe("Message A2");
    expect(sentPayloads[1]?.clearedBefore).toBe(false);

    // Turn 3 executes on claude (B): triggers handoff from A!
    await service.send({
      conversationId: conv.conversationId,
      actorId: "u1",
      clientRequestId: "r3",
      origin: "human",
      inputKey: "k3",
      message: "Message B1",
      backend: "claude"
    });
    completeRunningTurns();
    expect(sentPayloads[2]?.backend).toBe("claude");
    expect(sentPayloads[2]?.message).toContain("<quoted_conversation_history>");
    expect(sentPayloads[2]?.message).toContain("Message A2");
    expect(store.conversations.get("default", conv.conversationId)?.executionHeadBackend).toBe("claude");

    // Turn 4 switches back to codex (A): MUST clear stale codex session and send handoff including B1!
    await service.send({
      conversationId: conv.conversationId,
      actorId: "u1",
      clientRequestId: "r4",
      origin: "human",
      inputKey: "k4",
      message: "Message A3",
      backend: "codex"
    });
    expect(sentPayloads[3]?.backend).toBe("codex");
    expect(sentPayloads[3]?.clearedBefore).toBe(true);
    expect(sentPayloads[3]?.message).toContain("<quoted_conversation_history>");
    expect(sentPayloads[3]?.message).toContain("Message B1");

    // Logical user messages stored in DB remain clean (no duplicated handoff blocks!)
    const storedMsgs = store.conversations.listMessages("default", conv.conversationId, 20);
    expect(storedMsgs.map((m) => m.text)).toEqual(["Message A1", "Message A2", "Message B1", "Message A3"]);
    const turns=store.conversations.listTurns("default",conv.conversationId,10);
    const handoff=turns.find(t=>t.turnId==="turn-4")?.handoff;
    expect(handoff).toMatchObject({sourceConversationId:conv.conversationId,sourceGeneration:0,fromBackend:"claude",
      boundarySeq:storedMsgs[3]?.inputBoundarySeq,meta:{includedMessages:3,omittedMessages:0}});
    expect(handoff?.selection.map(({messageId,revision})=>({messageId,revision}))).toEqual(
      storedMsgs.slice(0,3).map(({messageId,revision})=>({messageId,revision})));
    expect(turns.find(t=>t.turnId==="turn-2")?.handoff).toBeNull();
  });

  it("supports title/pin/archive patching with optimistic concurrency", () => {
    const { store } = createTempStore();
    const repo = store.conversations;
    repo.ensure("default", "c-attr");
    const updated = repo.patchAttributes({
      workspaceId: "default",
      conversationId: "c-attr",
      expectedRevision: 0,
      title: "Mobile Refactor",
      pinned: true
    });
    expect(updated.title).toBe("Mobile Refactor");
    expect(updated.pinned).toBe(true);
    expect(updated.attrRevision).toBe(1);

    expect(() =>
      repo.patchAttributes({
        workspaceId: "default",
        conversationId: "c-attr",
        expectedRevision: 0,
        title: "Stale edit"
      })
    ).toThrow("conversation_attr_revision_conflict");
  });

  it("never inherits an assistant output finalized after a steer input into a beforeInput fork on that input", () => {
    const { store } = createTempStore();
    const repo = store.conversations;
    const ws = "default";
    const conv = "steer-parent";
    repo.ensure(ws, conv);
    const accept = (requestId: string, text: string, mode: "start" | "steer") => {
      repo.reserveSend({ workspaceId: ws, conversationId: conv, actorId: "a1", requestId, requestHash: requestId });
      return repo.acceptedSend({
        workspaceId: ws, conversationId: conv, actorId: "a1", requestId, origin: "human",
        inputKey: requestId, text, backendKind: "codex", backendSessionId: "native-1", turnId: "turn-1", mode
      });
    };
    const output = (phase: string, text: string, sourceKey: string) => repo.upsertOutput({
      workspaceId: ws, conversationId: conv, generation: 0, backendKind:"codex",backendSessionId: "native-1", turnId: "turn-1",
      itemKey: "answer-1", phase, text, mediaUrls: [], sourceKey
    })!;

    const first = accept("req-1", "Start the task", "start");
    const streaming = output("delta", "Partial answer...", "answer-1:delta");
    expect(streaming.committedSeq).toBeNull();
    const steer = accept("req-2", "Actually, use SQLite", "steer");
    expect(steer.inputBoundarySeq).not.toBeNull();
    const seqAfterSteer = repo.latestSeq(ws, conv);
    // The answer row existed before the steer but is finalized only after it.
    const finalized = output("final", "Final answer", "answer-1:final");
    expect(finalized.messageId).toBe(streaming.messageId);
    expect(finalized.committedSeq).toBeGreaterThan(steer.committedSeq!);
    const seqAfterFinal = repo.latestSeq(ws, conv);

    const beforeSteer = repo.resolveForkPrefix({
      workspaceId: ws, conversationId: conv, sourceGeneration: 0,
      boundary: { kind: "beforeInput", messageId: steer.messageId, revision: steer.revision }
    });
    expect(beforeSteer.prefixMessages.map((m) => m.messageId)).toEqual([first.messageId]);
    expect(beforeSteer.retryText).toBe("Actually, use SQLite");

    const latestBeforeFinal = repo.resolveForkPrefix({
      workspaceId: ws, conversationId: conv, sourceGeneration: 0,
      boundary: { kind: "latest", expectedSeq: seqAfterSteer }
    });
    expect(latestBeforeFinal.prefixMessages.map((m) => m.text)).toEqual(["Start the task", "Actually, use SQLite"]);

    // A later revision of the committed answer never rewrites what an older boundary saw.
    output("final", "Edited answer", "answer-1:final-2");
    const latestAtFinal = repo.resolveForkPrefix({
      workspaceId: ws, conversationId: conv, sourceGeneration: 0,
      boundary: { kind: "latest", expectedSeq: seqAfterFinal }
    });
    expect(latestAtFinal.prefixMessages.map((m) => m.text)).toEqual(["Start the task", "Actually, use SQLite", "Final answer"]);

    // The forked child copies exactly the pre-steer prefix and can itself be forked again.
    const child = repo.createFork({
      workspaceId: ws, sourceConversationId: conv, sourceGeneration: 0,
      boundary: { kind: "beforeInput", messageId: steer.messageId, revision: steer.revision },
      intent: { kind: "retry" }, forkMode: "context_handoff", handoffMeta: null,
      actorId: "a1", clientRequestId: "fork-steer"
    });
    expect(child.copiedMessageCount).toBe(1);
    const childId = child.conversation.conversationId;
    expect(repo.listMessages(ws, childId, 10).map((m) => m.text)).toEqual(["Start the task"]);
    const grandchildPrefix = repo.resolveForkPrefix({
      workspaceId: ws, conversationId: childId, sourceGeneration: 0,
      boundary: { kind: "latest", expectedSeq: repo.latestSeq(ws, childId) }
    });
    expect(grandchildPrefix.prefixMessages.map((m) => m.text)).toEqual(["Start the task"]);

    // Replay after the parent moved on still returns the original child.
    const replay = repo.createFork({
      workspaceId: ws, sourceConversationId: conv, sourceGeneration: 0,
      boundary: { kind: "beforeInput", messageId: steer.messageId, revision: steer.revision },
      intent: { kind: "retry" }, forkMode: "context_handoff", handoffMeta: null,
      actorId: "a1", clientRequestId: "fork-steer"
    });
    expect(replay.replayed).toBe(true);
    expect(replay.conversation.conversationId).toBe(childId);
    expect(replay.copiedMessageCount).toBe(1);

    // Regenerate cannot guess which of the inputs on a steered turn produced the answer.
    const regenerate = repo.resolveRegenerateInput(ws, conv, finalized.messageId);
    expect(regenerate.status).toBe("ambiguous");
    expect(regenerate.status === "ambiguous" ? regenerate.candidates.map((m) => m.messageId) : [])
      .toEqual([first.messageId, steer.messageId]);
  });

  it("rejects switching to another backend while the old execution head is running, and steering across backends", async () => {
    const { store } = createTempStore();
    const sendUserMessage = vi.fn(async (input: { backend?: BackendKind }) => ({
      threadId: `${input.backend ?? "codex"}-sess`, turnId: `${input.backend ?? "codex"}-turn`
    }));
    const mockAgent = {
      getCapabilities: () => ({ sessionFork: false, turnSteer: false, perTurnPermissions: true }),
      clearConversationBinding: () => undefined,
      resumeConversation: async () => undefined,
      sendUserMessage
    } as unknown as AgentBackendPort;
    const forward = createBackendConversationForwarder({
      store,
      appServerClient: mockAgent,
      resolveBackendForConversation: ({ requestedBackend }) => requestedBackend ?? "codex",
      getExistingBackendSessionForConversation: ({ conversationId, backend }) => {
        const session = store.getBackendSession({ workspaceId: "default", conversationId, backendKind: backend });
        return session ? { threadId: session.backendSessionId } : null;
      },
      hasCompleteBackendSessionBinding: ({ binding }) => Boolean(binding?.threadId),
      isRecoverableBackendSessionError: () => false,
      scheduleMonitoringTurnExecution: () => undefined,
      logSystemEvent: () => undefined
    });
    const service = new ConversationService({ store, workspaceId: "default", forward });
    const conv = service.create();
    const send = (clientRequestId: string, backend: BackendKind, intent?: "send" | "steer") => service.send({
      conversationId: conv.conversationId, actorId: "u1", clientRequestId, origin: "human",
      inputKey: clientRequestId, message: "Message " + clientRequestId, backend,
      ...(intent ? { intent } : {})
    });

    await send("r1", "codex");
    expect(store.conversations.listRunningTurnsForConversation("default", conv.conversationId)).toHaveLength(1);

    await expect(send("r2", "claude")).rejects.toThrow("conversation_running");
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    // Not sent: the reservation is released so the same request can be retried once idle.
    expect(service.getSendRequest(conv.conversationId, "u1", "r2")).toBeNull();
    expect(store.conversations.get("default", conv.conversationId)?.executionHeadBackend).toBe("codex");

    store.conversations.markTurn({
      workspaceId: "default", backendKind: "codex", backendSessionId: "codex-sess", turnId: "codex-turn", status: "completed"
    });
    await expect(send("r3", "claude", "steer")).rejects.toThrow("steer_backend_mismatch");
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    await send("r2", "claude");
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect(store.conversations.get("default", conv.conversationId)?.executionHeadBackend).toBe("claude");
  });

  it("cuts afterMessage on a revised message at that revision's snapshot seq (P0-01) and deduplicates concurrent forkThread calls (P1-01)", async () => {
    const { store } = createTempStore();
    const repo = store.conversations;
    repo.ensure("default", "c-rev");

    repo.reserveSend({workspaceId:"default",conversationId:"c-rev",actorId:"u1",requestId:"r1",requestHash:"r1"});
    repo.acceptedSend({
      workspaceId: "default",
      conversationId: "c-rev",
      actorId: "u1",
      requestId: "r1",
      origin: "human",
      inputKey: "k1",
      text: "First prompt",
      backendKind: "codex",
      backendSessionId: "sess-rev",
      turnId: "t1",
      mode: "start"
    });
    const out1 = repo.upsertOutput({
      workspaceId: "default",
      conversationId: "c-rev",
      generation: 0,
      backendKind:"codex",backendSessionId: "sess-rev",
      turnId: "t1",
      itemKey: "item-1",
      phase: "final",
      text: "Initial draft",
      mediaUrls: [],
      sourceKey: "src-1"
    })!;
    // Interleaved steer message arrives before out1 is revised to revision 2
    repo.reserveSend({workspaceId:"default",conversationId:"c-rev",actorId:"u1",requestId:"r2",requestHash:"r2"});
    repo.acceptedSend({
      workspaceId: "default",
      conversationId: "c-rev",
      actorId: "u1",
      requestId: "r2",
      origin: "human",
      inputKey: "k2",
      text: "Steer clarification",
      backendKind: "codex",
      backendSessionId: "sess-rev",
      turnId: "t1",
      mode: "steer"
    });
    const out1Rev2 = repo.upsertOutput({
      workspaceId: "default",
      conversationId: "c-rev",
      generation: 0,
      backendKind:"codex",backendSessionId: "sess-rev",
      turnId: "t1",
      itemKey: "item-1",
      phase: "final",
      text: "Revised final answer",
      mediaUrls: [],
      sourceKey: "src-1-rev2"
    })!;
    expect(out1Rev2.revision).toBe(2);

    const prefix = repo.resolveForkPrefix({
      workspaceId: "default",
      conversationId: "c-rev",
      sourceGeneration: 0,
      boundary: { kind: "afterMessage", messageId: out1.messageId, revision: 2 }
    });
    // Must include the steer message committed before revision 2 AND the revision 2 text!
    expect(prefix.prefixMessages.map((m) => m.text)).toEqual([
      "First prompt",
      "Revised final answer",
      "Steer clarification"
    ]);

    // P1-01: Concurrent identical fork requests only invoke backend forkThread once.
    repo.markTurn({
      workspaceId: "default",
      backendKind: "codex",
      backendSessionId: "sess-rev",
      turnId: "t1",
      status: "completed"
    });
    let resolveFork!: (val: { threadId: string }) => void;
    const forkThread = vi.fn(
      () =>
        new Promise<{ threadId: string }>((resolve) => {
          resolveFork = resolve;
        })
    );
    const service = new ConversationService({
      store,
      workspaceId: "default",
      forward: vi.fn()
    });
    const forkService = new ConversationForkService({
      store,
      service,
      workspaceId: "default",
      agent: {
        getCapabilities: () => ({ sessionFork: true }) as never,
        forkThread
      } as never,
      resolveBackend: () => "codex",
      resolveOverrides: () => undefined
    });
    const latestSeq = repo.latestSeq("default", "c-rev");
    const req = {
      sourceConversationId: "c-rev",
      sourceGeneration: 0,
      boundary: { kind: "latest" as const, expectedSeq: latestSeq },
      intent: { kind: "fork" as const },
      actorId: "u1",
      clientRequestId: "concurrent-fork-1"
    };
    const p1 = forkService.createFork(req);
    const p2 = forkService.createFork(req);
    await vi.waitFor(() => expect(forkThread).toHaveBeenCalledTimes(1));
    const renamed=vi.fn();
    const renaming=service.patchAttributes("c-rev",{expectedRevision:0,title:"Renamed"}).then(value=>{renamed();return value;});
    await new Promise(resolve => setImmediate(resolve));
    expect(renamed).not.toHaveBeenCalled();
    resolveFork({ threadId: "forked-once-thread" });
    const [res1, res2, updated] = await Promise.all([p1, p2, renaming]);
    expect(forkThread).toHaveBeenCalledTimes(1);
    expect(res1.fork.conversation.conversationId).toBe(res2.fork.conversation.conversationId);
    expect(res2.fork.replayed).toBe(true);
    expect(renamed).toHaveBeenCalledTimes(1);
    expect(updated).toMatchObject({title:"Renamed",generation:0});

    forkThread.mockRejectedValueOnce(new Error("connection dropped after dispatch"));
    const uncertain = {...req, boundary:{...req.boundary,expectedSeq:repo.latestSeq("default","c-rev")}, clientRequestId:"uncertain-fork"};
    await expect(forkService.createFork(uncertain)).rejects.toThrow("native_fork_unconfirmed");
    await expect(forkService.createFork(uncertain)).rejects.toThrow("native_fork_unconfirmed");
    await expect(forkService.createFork({...uncertain,boundary:{...uncertain.boundary,expectedSeq:uncertain.boundary.expectedSeq+1}}))
      .rejects.toThrow("client_request_id_conflict");
    expect(forkThread).toHaveBeenCalledTimes(2);
  });
});
