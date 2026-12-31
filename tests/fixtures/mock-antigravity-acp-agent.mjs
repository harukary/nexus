import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export function start({ trace, scenario }) {
  const entries = [
    ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
    ["gemini-4-carbon", ["low", "medium", "high"]],
    ["gemini-3.8-flash", ["low", "medium", "high"]],
    ["claude-4-sonnet", ["high"]],
    ["gpt-5", ["high"]],
    ["gemini-4-orchestrator", ["high"]]
  ];
  const option = (id, currentValue, values) => ({
    id, category: id, type: "select", currentValue, options: values.map((value) => ({ name: value, value }))
  });
  const settings = new Map();
  let prompt;
  let steeringPrompt;
  let count = 0;
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
  const chunk = (sessionId, sessionUpdate, text) =>
    update(sessionId, { sessionUpdate, content: { type: "text", text } });
  const getConfig = (sessionId) => {
    const { model, effort } = settings.get(sessionId);
    return { configOptions: [
      option("model", model, entries.map(([value]) => value)),
      option("thought_level", effort, ["low", "medium", "high", "xhigh"]),
      option("mode", "default", ["default"])
    ] };
  };
  const catalog = { availableModels: entries.flatMap(([model, efforts]) =>
    efforts.map((effort) => ({ modelId: model + "-" + effort }))) };
  appendFileSync(trace, JSON.stringify({ launchArgs: process.argv.slice(2) }) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const message = JSON.parse(line);
    appendFileSync(trace, line + "\n");
    const { id, method, params } = message;
    const reply = (result) => send({ id, result });
    const authRequired = () => send({ id, error: { code: -32000, message: "mock-secret-from-native" } });
    switch (method) {
      case "initialize":
        if (scenario === "login-init-wait") return;
        return scenario === "initialize-auth" ? authRequired() : reply({
          protocolVersion: 1,
          authMethods: scenario === "login-unsupported" ? [] : [{ id: "oauth-personal", name: "Google" }],
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: scenario !== "no-http-mcp" }, promptCapabilities: { image: scenario !== "no-image" }, sessionCapabilities: scenario === "load-only" ? { close: {} } : { resume: {}, close: {} } }
        });
      case "authenticate":
        if (params.methodId !== "oauth-personal") return send({ id, error: { code: -32602, message: "unexpected authentication" } });
        if (scenario === "login-wait") return;
        if (scenario === "login-failed") return authRequired();
        return reply({});
      case "session/new": {
        if (scenario === "session-auth" || scenario === "login-verification-failed") return authRequired();
        const sessionId = "mock-session-" + ++count;
        settings.set(sessionId, { model: "gemini-4-neon", effort: "high" });
        return reply({ sessionId, ...getConfig(sessionId), models: catalog });
      }
      case "session/resume":
      case "session/load":
        count++;
        settings.set(params.sessionId, { model: "gemini-4-neon", effort: "high" });
        if (method === "session/load") {
          chunk(params.sessionId, "agent_message_chunk", "replayed history");
          update(params.sessionId, { sessionUpdate: "usage_update", used: 99, size: 100 });
        }
        return reply(getConfig(params.sessionId));
      case "session/close":
        settings.delete(params.sessionId);
        return reply({});
      case "session/set_config_option": {
        const target = settings.get(params.sessionId);
        if (scenario !== "config-mismatch") {
          target[params.configId === "model" ? "model" : "effort"] = params.value;
        }
        return reply(getConfig(params.sessionId));
      }
      case "session/prompt": {
        const { sessionId } = params;
        if (scenario === "usage-before-error") {
          update(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1048576 });
          return authRequired();
        }
        if (scenario === "turn-auth") return authRequired();
        if (scenario === "transcript") {
          const logs = path.join(process.argv[process.argv.indexOf("--gemini-dir") + 1], "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
          mkdirSync(logs, { recursive: true });
          const step = (value) => appendFileSync(path.join(logs, "transcript.jsonl"), JSON.stringify(
            { created_at: new Date().toISOString(), content: "mock-secret-transcript-body", ...value }) + "\n");
          step({ step_index: count * 10, type: "USER_INPUT" });
          step({ step_index: count * 10 + 1, type: "PLANNER_RESPONSE", thinking: "mock-secret-thinking",
            model: "gemini-4-neon-high", input_tokens: 100, cache_read_tokens: 40, output_tokens: 7 });
          count++;
          chunk(sessionId, "agent_message_chunk", "final");
          return reply({ stopReason: "end_turn" });
        }
        if (scenario === "disconnect") return process.exit(3);
        if (scenario === "usage") {
          update(sessionId, { sessionUpdate: "usage_update", used: 42000, size: 1048576, _meta: { private: "mock-secret" } });
          update("unrelated-session", { sessionUpdate: "usage_update", used: 99, size: 100 });
          chunk(sessionId, "agent_message_chunk", "final");
          update(sessionId, { sessionUpdate: "usage_update", used: 18002, size: 1048576 });
          update(sessionId, { sessionUpdate: "usage_update", used: -1, size: 1048576 });
          update(sessionId, { sessionUpdate: "usage_update", used: 99, size: 0 });
          update(sessionId, { sessionUpdate: "usage_update", used: 101, size: 100 });
          return reply({ stopReason: "end_turn" });
        }
        if (scenario.startsWith("steer")) {
          if (prompt === undefined) {
            prompt = id;
            chunk(sessionId, "agent_message_chunk", "before");
            update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-tool", kind: "execute", status: "in_progress" });
            return;
          }
          if (scenario === "steer-rejected") return send({ id, error: { code: -32602, message: "rejected" } });
          if (scenario === "steer-disconnect") return process.exit(3);
          if (scenario === "steer-cancel-handoff") { steeringPrompt = id; return; }
          const old = prompt;
          prompt = id;
          const text = params.prompt.filter((block) => block.type === "text").at(-1)?.text ?? "image";
          const messages = [
            { id: old, result: { stopReason: "end_turn" } },
            { method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "native-tool", status: "completed" } } },
            { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after:" + text } } } }
          ];
          if (scenario === "steer-out-of-order") {
            const previous = messages.shift();
            messages.push({ id, result: { stopReason: "end_turn" } }, previous);
            prompt = undefined;
          } else if (text === "finish") {
            messages.push({ id, result: { stopReason: "end_turn" } });
            prompt = undefined;
          }
          // Emit the response and following updates in the same stdout chunk.
          return process.stdout.write(messages.map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n").join(""));
        }
        chunk(sessionId, "agent_thought_chunk", "thought");
        chunk(sessionId, "agent_message_chunk", "before");
        if (scenario === "permission") {
          prompt = id;
          return send({ id: "permission", method: "session/request_permission", params: {
            sessionId, toolCall: { toolCallId: "native-tool", kind: "execute", title: "mock-secret-from-tool" },
            options: [
              { kind: "allow_always", optionId: "persist-native" },
              { kind: "allow_once", optionId: "allow-native" },
              { kind: "reject_once", optionId: "reject-native" }
            ]
          } });
        }
        if (scenario === "cancel") { prompt = id; return; }
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-tool", name: "run_command", title: "Run command", kind: "execute", status: "in_progress", rawInput: { CommandLine:"printf worklog-probe", toolSummary:"Print a marker", extra:"mock-secret-from-tool" } });
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "native-tool", status: "completed", rawOutput:{exit_code:0,output:"worklog-probe",extra:"mock-secret-from-tool"},content:[{type:"content",content:{type:"text",text:"worklog-probe"}}] });
        update(sessionId, { sessionUpdate: "plan", entries: [{ content: "plan", priority: "medium", status: "completed" }] });
        update(sessionId, { sessionUpdate: "config_option_update", ...getConfig(sessionId) });
        chunk(sessionId, "agent_message_chunk", "final");
        return reply({ stopReason: "end_turn" });
      }
      case "session/cancel":
        if (steeringPrompt !== undefined) send({ id: steeringPrompt, result: { stopReason: "cancelled" } });
        return send({ id: prompt, result: { stopReason: "cancelled" } });
      default:
        if (id === "permission" && !method) return send({ id: prompt, result: { stopReason: "end_turn" } });
        if (id !== undefined) return send({ id, error: { code: -32601, message: "unexpected method" } });
    }
  });
}
