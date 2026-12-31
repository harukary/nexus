import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AntigravityClient } from "../../src/backends/antigravity/client.js";
import { AcpStdioConnection } from "../../src/backends/antigravity/stdio.js";
import { smokeSelection, verifyPromptSelection, type SmokeObservation } from "../helpers/antigravity-smoke-selection.js";
import { safeChildEnvironment } from "../../src/config/child-env.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { ConversationService } from "../../src/conversations/service.js";
import { createTestStore } from "../helpers/createTestStore.js";

it.skipIf(process.env.REAL_ANTIGRAVITY_ACP_E2E !== "1")(
  "uses native ACP authentication and catalog, and persists an actual completed response",
  async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-real-acp-"));
    const store = createTestStore();
    const workspaceId = "default";
    const conversationId = "live-antigravity-smoke";
    const marker = Array.from({length:24},()=>"NEXUS_ANTIGRAVITY_ACP_OK").join(" ");
    const projector = new ConversationEventProjector(store, workspaceId, cwd);
    let observing = true;
    let approvalRequested = false;
    const client = new AntigravityClient({
      command: process.env.ANTIGRAVITY_COMMAND ?? "agy",
      cwd,
      nexusHome: path.join(cwd, "nexus"),
      env: safeChildEnvironment(),
      settings: () => ({ approvalPolicy: "on-request", terminalSandbox: true }),
      sessions: store,
      onEvent: event => {
        if (observing) projector.onBackendEvent({ backend: "antigravity", ...event });
      },
      onApprovalRequest: async () => {
        approvalRequested = true;
        throw new Error("Tool approval is not permitted in this smoke test");
      }
    });
    // Observe real ACP notifications at their native decoding boundary without changing production instrumentation.
    const updates=vi.spyOn(client as unknown as {onUpdate(rpc:unknown,params:unknown):void},"onUpdate");
    const observations: SmokeObservation[] = [];
    const observeSelectionRequests = () => {
      const original = AcpStdioConnection.prototype.request;
      return vi.spyOn(AcpStdioConnection.prototype, "request").mockImplementation(function (this: AcpStdioConnection, method, params, ...rest) {
        if (method === "session/prompt") observations.push({ method, sessionId: params.sessionId });
        const result = original.call(this, method, params, ...rest);
        if (method !== "session/new" && method !== "session/set_config_option") return result;
        return result.then(reply => {
          observations.push({ method, sessionId: params.sessionId, result: reply });
          return reply;
        });
      });
    };
    let rpc: ReturnType<typeof observeSelectionRequests> | undefined;
    try {
      expect(await client.getAuthStatus()).toBe("authenticated");
      const models = await client.listModels({});
      expect(models.data.length).toBeGreaterThan(0);
      const selection = smokeSelection(process.env.REAL_ANTIGRAVITY_ACP_MODEL, process.env.REAL_ANTIGRAVITY_ACP_EFFORT, models.data);
      if (selection) rpc = observeSelectionRequests();
      const service = new ConversationService({
        store, workspaceId,
        forward: async input => ({
          ...await client.sendUserMessage({ workspaceId, ...input, overrides: { ...input.overrides, cwd } }),
          backend: "antigravity", mode: "start"
        }),
        onAccepted: result => projector.onAccepted(result)
      });
      const input = {
        ...(selection ? { overrides: selection } : {}),
        conversationId, origin: "human" as const, actorId: "fixture", inputKey: "live-smoke",
        clientRequestId: "live-smoke", message: `Do not use tools. Reply exactly with ${marker} and nothing else.`
      };
      const result = await service.send(input);
      if (result.status !== "accepted") throw new Error("Native ACP input was not accepted");
      if (selection) verifyPromptSelection(selection, result.threadId, observations);
      expect(await service.send(input)).toEqual(result);
      expect(store.getBackendSession({ workspaceId, conversationId, backendKind: "antigravity" }))
        .toMatchObject({ backendSessionId: result.threadId, backendSessionDirectory: cwd });
      await vi.waitFor(() => {
        expect(store.conversations.listMessages(workspaceId, conversationId, 20))
          .toContainEqual(expect.objectContaining({ kind: "assistant", phase: "final", text: marker }));
        expect(store.conversations.listTurns(workspaceId, conversationId, 10))
          .toEqual([expect.objectContaining({ turnId: result.turnId, status: "completed" })]);
      }, { timeout: 90_000, interval: 500 });
      const nativeDeltas=updates.mock.calls.filter(([,params])=>{
        const event=params as {sessionId?:string;update?:{sessionUpdate?:string;content?:{type?:string;text?:string}}};
        return event.sessionId===result.threadId&&event.update?.sessionUpdate==="agent_message_chunk"&&
          event.update.content?.type==="text"&&Boolean(event.update.content.text);
      }).length;
      const assistant=store.conversations.listMessages(workspaceId,conversationId,20).find(message=>message.kind==="assistant"&&message.phase==="final")!;
      const events=store.conversations.listEvents(workspaceId,conversationId,0,1024).filter(event=>
        event.type==="message.upserted"&&event.payload.messageId===assistant.messageId);
      const checkpoints=events.filter(event=>["streaming","delta"].includes(String(event.payload.phase))).length;
      const finalWrites=events.filter(event=>event.payload.phase==="final").length;
      expect(nativeDeltas).toBeGreaterThan(0);
      expect(checkpoints).toBeGreaterThan(0);
      expect(checkpoints).toBeLessThanOrEqual(nativeDeltas);
      expect(finalWrites).toBe(1);
      console.info("Native Antigravity stream measurement",{nativeDeltas,checkpoints,finalWrites});
      expect(approvalRequested).toBe(false);
      expect(await client.getThreadRunState({ workspaceId, threadId: result.threadId })).toEqual({ running: false });
    } finally {
      observing = false;
      rpc?.mockRestore();
      updates.mockRestore();
      try { await client.close(); }
      finally {
        store.close();
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
  120_000
);
