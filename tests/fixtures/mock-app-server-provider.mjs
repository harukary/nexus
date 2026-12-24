import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const providers = new Map();
const openRouterModels = new Set([
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-0731",
  "deepseek/deepseek-v4.1-flash",
  "qwen/qwen3.7-flash",
  "qwen/qwen3.8-flash"
]);

function write(id, result, error) {
  process.stdout.write(`${JSON.stringify(error ? { id, error } : { id, result })}\n`);
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write(msg.id, { userAgent: "provider-probe" });
  } else if (msg.method === "thread/start") {
    const provider = msg.params?.modelProvider ?? "openai";
    if (provider === "openrouter" && (
      !openRouterModels.has(msg.params?.model) ||
      msg.params?.config?.model_providers?.openrouter?.wire_api !== "responses" ||
      msg.params?.config?.model_providers?.openrouter?.env_key !== "OPENROUTER_API_KEY"
    )) {
      write(msg.id, null, { code: -32602, message: "invalid OpenRouter thread configuration" });
      return;
    }
    const threadId = `thread-${provider}`;
    providers.set(threadId, provider);
    write(msg.id, { thread: { id: threadId, modelProvider: provider }, modelProvider: provider });
  } else if (msg.method === "thread/read") {
    const provider = providers.get(msg.params?.threadId) ??
      (msg.params?.threadId === "thread-openrouter" ? "openrouter" : "openai");
    write(msg.id, { thread: { id: msg.params?.threadId, modelProvider: provider, turns: [] } });
  } else if (msg.method === "thread/resume") {
    if (msg.params?.threadId === "thread-openrouter" &&
        msg.params?.config?.model_providers?.openrouter?.wire_api !== "responses") {
      write(msg.id, null, { code: -32602, message: "OpenRouter config missing on resume" });
      return;
    }
    write(msg.id, { thread: { id: msg.params?.threadId } });
  } else if (msg.method === "turn/start") {
    write(msg.id, { turn: { id: "turn-1", status: "completed", items: [] } });
  } else if (msg.method === "model/list") {
    write(msg.id, {
      data: [{ id: "gpt", model: "gpt-5.6-sol", displayName: "GPT", description: "OpenAI", isDefault: true }],
      nextCursor: null
    });
  }
});
