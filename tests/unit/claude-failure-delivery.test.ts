import path from "node:path";
import { expect, it, vi } from "vitest";
import { ClaudeCliClient } from "../../src/backends/claude/client.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { ConversationService } from "../../src/conversations/service.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

it.each(["AUTH_ERROR_WITH_MESSAGE", "AUTH_ERROR_WITHOUT_MESSAGE", "ASSISTANT_THEN_ERROR", "STREAM_THEN_ERROR"])(
  "persists the Claude failure and any partial answer in the native conversation: %s", async (message) => {
    const store = new SqliteStore(":memory:");
    applyTestMigrations(store);
    const conversationId = "conv_failure";
    const projector = new ConversationEventProjector(store, "default", process.cwd());
    const order: string[] = [];
    const client = new ClaudeCliClient({ command: process.execPath, cwd: process.cwd(),
      rememberSessionBinding: ({ workspaceId, threadId }) => {
        store.upsertBackendSession({ workspaceId, conversationId, backendKind: "claude", backendSessionId: threadId });
      },
      onStreamEvent: event => {
        if (event.method === "item/completed") order.push("text:" + JSON.parse(event.payloadJson).item.text);
        projector.onBackendEvent({backend:"claude",...event});
      },
      onLifecycleEvent: event => {
        order.push(event.eventType);
        projector.onBackendEvent({backend:"claude",method:event.eventType,payloadJson:event.payloadJson});
      }
    });
    const internal = client as unknown as { buildArgs: (input: unknown) => string[] };
    const buildArgs = internal.buildArgs.bind(client);
    internal.buildArgs = input => [path.resolve("tests/fixtures/mock-claude-cli.mjs"), ...buildArgs(input)];
    const service = new ConversationService({
      store, workspaceId:"default",
      forward: async input => ({...await client.sendUserMessage({workspaceId:"default",...input}),backend:"claude",mode:"start"}),
      onAccepted: result => projector.onAccepted(result)
    });
    try {
      const sent = await service.send({conversationId, message, origin:"human", actorId:"test", inputKey:"test:failure", clientRequestId:"failure"});
      expect(sent.status).toBe("accepted");
      await vi.waitFor(() => expect(store.conversations.listTurns("default", conversationId, 10)[0]?.status).toBe("failed"));
      expect(order.at(-1)).toBe("backend.claude.turn_failed");
      const output = store.conversations.listMessages("default",conversationId,10).filter(m => m.kind === "assistant").map(m => m.text);
      if (message === "ASSISTANT_THEN_ERROR") {
        expect(output).toHaveLength(2);
        expect(output[0]).toContain("Useful partial answer");
        expect(output[1]).toContain("Tool failed");
      } else if (message === "STREAM_THEN_ERROR") {
        const messages = store.conversations.listMessages("default",conversationId,10);
        expect(messages.filter(m=>m.kind==="assistant")).toMatchObject([
          {text:"Interrupted draft",phase:"partial",execution:{itemId:"assistant:msg_stream"}},
          {text:expect.stringContaining("Tool failed"),phase:"final"}
        ]);
        expect(JSON.stringify(messages)).not.toContain("PRIVATE_");
      } else {
        expect(output).toHaveLength(1);
        expect(output[0]).toContain("Not logged in");
      }
    } finally { await client.close(); store.close(); }
  }
);
