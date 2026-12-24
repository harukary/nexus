import { describe, expect, it, vi } from "vitest";

import { StdioAppServerClient, type AppServerStreamEvent } from "../../src/backends/appserver/client.js";
import { createClaudeBackendAdapter } from "../../src/backends/adapters/claude.js";
import { createCodexBackendAdapter } from "../../src/backends/adapters/codex.js";
import { createOpencodeBackendAdapter } from "../../src/backends/adapters/opencode.js";
import { ClaudeCliClient } from "../../src/backends/claude/client.js";
import { OpencodeClient } from "../../src/backends/opencode/client.js";
import type { AgentBackendPort, BackendKind } from "../../src/backends/port.js";
import { extractAssistantStreamOutputFromRawEvent, type AssistantStreamOutput } from "../../src/stream/assistant-output.js";

const shouldRunRealLlmE2E = process.env.REAL_BACKEND_ADAPTER_LLM_E2E === "1";
const realIt = shouldRunRealLlmE2E ? it : it.skip;
const shouldRunRealClaudeE2E = shouldRunRealLlmE2E || process.env.REAL_CLAUDE_BACKEND_E2E === "1";
const realClaudeIt = shouldRunRealClaudeE2E ? it : it.skip;

async function verifyInterruption(client: AgentBackendPort, backend: BackendKind, events: AppServerStreamEvent[], model?: string): Promise<void> {
  const before = events.length;
  const turn = await client.sendUserMessage({ workspaceId: "default", conversationId: `real-${backend}-interrupt:${Date.now()}`,
    message: "Do not use tools. Immediately print HARNESS on 500 separate lines. Do not abbreviate or explain.",
    ...(model ? { overrides: { model, ...(backend === "codex" ? { reasoningEffort: "low" as const, sandboxMode: "read-only" as const, approvalPolicy: "never" as const } : {}) } } : {}) });
  const reference = { workspaceId: "default", backend, threadId: turn.threadId };
  expect(client.getCapabilities?.().turnInterrupt).toBe(true);
  await vi.waitFor(() => {
    expect(events.slice(before).some((event) => {
      const payload = parsePayload(event.payloadJson);
      const item = payload?.item as { type?: string } | undefined;
      if (backend === "codex" && event.method === "item/started" && payload?.threadId === turn.threadId &&
          (item?.type === "reasoning" || item?.type === "agentMessage")) return true;
      const output = extractAssistantStreamOutputFromRawEvent({ backend, method: event.method, payloadJson: event.payloadJson });
      return output?.threadId === turn.threadId && output.stage !== "completed";
    })).toBe(true);
  }, { timeout: 30000, interval: 10 });
  expect((await client.getThreadRunState!(reference)).running).toBe(true);
  await client.interruptTurn!({ ...reference, turnId: turn.turnId });
  await client.waitUntilThreadIdle({ ...reference, timeoutMs: 15000 });
  expect((await client.getThreadRunState!(reference)).running).toBe(false);
}

function splitCommandArgs(input: string | undefined, fallback: string[]): string[] {
  const parts = (input ?? "").split(/\s+/).filter((value) => value.length > 0);
  return parts.length > 0 ? parts : fallback;
}

function waitForAssistantOutput(input: {
  backend: "codex" | "opencode" | "claude";
  events: AppServerStreamEvent[];
  expectedText: string;
  timeoutMs: number;
  diagnostics?: () => unknown;
}): Promise<AssistantStreamOutput> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      for (const event of input.events) {
        const payload = parsePayload(event.payloadJson);
        const terminalError = event.method === "error" && payload?.willRetry === false
          ? (payload.error as { message?: string } | undefined)?.message : null;
        if (terminalError) {
          clearInterval(timer);
          reject(new Error(`${input.backend} terminal error: ${terminalError}`));
          return;
        }
        const errorText = pickNestedText(payload);
        if (errorText?.toLowerCase().includes(`${input.backend} error:`)) {
          clearInterval(timer);
          reject(
            new Error(
              [
                `${input.backend} returned an error output before the expected marker`,
                `error=${errorText}`,
                `events=${JSON.stringify(input.events.slice(-20))}`,
                `diagnostics=${JSON.stringify(input.diagnostics?.() ?? null)}`
              ].join("\n")
            )
          );
          return;
        }
        const output = extractAssistantStreamOutputFromRawEvent({
          backend: input.backend,
          method: event.method,
          payloadJson: event.payloadJson
        });
        if (output?.kind === "assistant" && output.stage === "completed" && output.text.trim() === input.expectedText) {
          clearInterval(timer);
          resolve(output);
          return;
        }
      }
      if (Date.now() - startedAt >= input.timeoutMs) {
        clearInterval(timer);
        reject(
          new Error(
            [
              `timed out waiting for ${input.backend} assistant output exactly matching ${input.expectedText}`,
              `events=${JSON.stringify(input.events.slice(-20))}`,
              `diagnostics=${JSON.stringify(input.diagnostics?.() ?? null)}`
            ].join("\n")
          )
        );
      }
    }, 500);
  });
}

function parsePayload(payloadJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function pickNestedText(payload: Record<string, unknown> | null): string | null {
  const item = payload?.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return null;
  }
  const text = (item as Record<string, unknown>).text;
  return typeof text === "string" ? text : null;
}

describe("real backend adapter LLM e2e", () => {
  realIt(
    "sends input through the Codex adapter and receives normalized LLM output",
    async () => {
      const events: AppServerStreamEvent[] = [];
      const codexCommand = process.env.CODEX_COMMAND ?? "codex";
      const client = createCodexBackendAdapter(
        new StdioAppServerClient({
          command: codexCommand,
          args: ["app-server"],
          cwd: process.cwd(),
          env: {
            ...process.env,
            CODEX_DISABLE_TELEMETRY: "1"
          },
          threadStartDeveloperInstructions: "Do not use tools. Follow the requested response format.",
          onStreamEvent: (event) => events.push(event)
        })
      );

      try {
        const marker = "NEXUS_CODEX_ADAPTER_E2E_OK";
        const catalog = await client.listModels({ limit: 100 });
        const model = process.env.CODEX_E2E_MODEL ?? catalog.data.find((item) => item.isDefault)?.model ?? catalog.data[0]?.model;
        if (!model) throw new Error("No supported Codex model available for E2E");
        const turn = await client.sendUserMessage({
          workspaceId: "default",
          conversationId: `real-codex-adapter-e2e:${Date.now()}`,
          message: `Reply exactly with ${marker} and no other text.`,
          overrides: {
            model,
            approvalPolicy: "never",
            cwd: process.cwd(),
            sandboxMode: "read-only"
          }
        });
        const output = await waitForAssistantOutput({
          backend: "codex",
          events,
          expectedText: marker,
          timeoutMs: 180_000
        });

        expect(turn.threadId).toBeTruthy();
        expect(turn.turnId).toBeTruthy();
        expect(output.threadId).toBe(turn.threadId);
        expect(output.text.trim()).toBe(marker);
        await verifyInterruption(client, "codex", events, model);
      } finally {
        await client.close();
      }
    },
    210_000
  );

  realIt(
    "sends input through the OpenCode adapter and receives normalized LLM output",
    async () => {
      const events: AppServerStreamEvent[] = [];
      const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
      const processExits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
      const opencodeCommand = "opencode";
      const opencodeModel = process.env.OPENCODE_E2E_MODEL ?? "opencode-go/deepseek-v4-flash";
      const opencodeArgs = splitCommandArgs(process.env.OPENCODE_SERVE_ARGS, ["serve", "--port", "0", "--hostname", "127.0.0.1"]);
      const client = createOpencodeBackendAdapter(
        new OpencodeClient({
          command: opencodeCommand,
          args: opencodeArgs,
          cwd: process.cwd(),
          env: process.env,
          resolveSessionBinding: () => null,
          resolveSessionDirectory: () => null,
          rememberSessionBinding: () => {},
          forgetSessionBinding: () => {},
          onStreamEvent: (event) => events.push(event),
          onLifecycleEvent: (event) => lifecycleEvents.push(event),
          onProcessExit: (event) => processExits.push(event)
        })
      );

      try {
        const marker = "NEXUS_OPENCODE_ADAPTER_E2E_OK";
        const turn = await client.sendUserMessage({
          workspaceId: "default",
          conversationId: `real-opencode-adapter-e2e:${Date.now()}`,
          message: `Reply exactly with ${marker} and no other text.`,
          overrides: {
            cwd: process.cwd(),
            model: opencodeModel
          }
        });
        const output = await waitForAssistantOutput({
          backend: "opencode",
          events,
          expectedText: marker,
          timeoutMs: 180_000,
          diagnostics: () => ({
            opencodeCommand,
            opencodeModel,
            opencodeArgs,
            lifecycleEvents: lifecycleEvents.slice(-30),
            processExits
          })
        });

        expect(turn.threadId).toBeTruthy();
        expect(turn.turnId).toBeTruthy();
        expect(output.threadId).toBe(turn.threadId);
        expect(output.text.trim()).toBe(marker);
        await verifyInterruption(client, "opencode", events, opencodeModel);
      } finally {
        await client.close();
      }
    },
    210_000
  );

  realClaudeIt(
    "sends input through the Claude adapter and receives normalized LLM output",
    async () => {
      const events: AppServerStreamEvent[] = [];
      const lifecycleEvents: Array<{ eventType: string; payloadJson: string }> = [];
      const processExits: Array<{ threadId: string; code: number | null; signal: NodeJS.Signals | null }> = [];
      const claudeCommand = process.env.CLAUDE_COMMAND ?? "claude";
      const client = createClaudeBackendAdapter(
        new ClaudeCliClient({
          command: claudeCommand,
          cwd: process.cwd(),
          env: process.env,
          defaultModel: "haiku",
          onStreamEvent: (event) => events.push(event),
          onLifecycleEvent: (event) => lifecycleEvents.push(event),
          onProcessExit: (event) => processExits.push(event)
        })
      );

      try {
        const marker = "NEXUS_CLAUDE_ADAPTER_E2E_OK";
        const turn = await client.sendUserMessage({
          workspaceId: "default",
          conversationId: `real-claude-adapter-e2e:${Date.now()}`,
          message: `Reply exactly with ${marker} and no other text.`,
          overrides: {
            cwd: process.cwd(),
            model: "haiku"
          }
        });
        const output = await waitForAssistantOutput({
          backend: "claude",
          events,
          expectedText: marker,
          timeoutMs: 180_000,
          diagnostics: () => ({
            claudeCommand,
            lifecycleEvents: lifecycleEvents.slice(-30),
            processExits
          })
        });

        expect(turn.threadId).toBeTruthy();
        expect(turn.turnId).toBeTruthy();
        expect(output.threadId).toBe(turn.threadId);
        expect(output.text.trim()).toBe(marker);
        await verifyInterruption(client, "claude", events, "haiku");
      } finally {
        await client.close();
      }
    },
    210_000
  );
});
