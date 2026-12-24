import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

export interface RealAppServerProbeOptions {
  prompt: string;
  cwd: string;
  developerInstructions?: string;
  approvalPolicy?: "untrusted" | "on-failure" | "on-request" | "never";
  sandboxPolicy?: {
    type: "readOnly" | "workspaceWrite" | "dangerFullAccess";
  };
  timeoutMs?: number;
  maxCommandExecutions?: number;
}

export interface RealAppServerProbeResult {
  threadId: string;
  turnId: string;
  summary: string;
  firstAssistantMessage: string | null;
  observedPrimarySkill: string | null;
  skillReadCommands: string[];
  commandExecutions: string[];
  skillsList: string[];
}

interface PendingRequest {
  resolve: (value: JsonRpcResponse) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
}

interface JsonRpcResponse {
  id?: string | number;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
  };
  method?: string;
  params?: Record<string, unknown>;
}

export function resolveRealProbeCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const nexusHome = env.NEXUS_HOME || path.join(os.homedir(), ".nexus");
  return env.CODEX_HOME || path.join(nexusHome, ".codex");
}

function parseSkillFromCommand(command: string): string | null {
  const match = command.match(
    /(?:^|\/)(?:\.agents|\.codex|\.opencode|\.nexus|global\/nexus)\/skills(?:\/claw)?\/([^/\s]+)\/SKILL\.md/,
  );
  return match?.[1] ?? null;
}

export async function runRealAppServerSkillProbe(
  options: RealAppServerProbeOptions
): Promise<RealAppServerProbeResult> {
  const codexHome = resolveRealProbeCodexHome();
  const child = spawn("codex", ["app-server"], {
    cwd: options.cwd,
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_DISABLE_TELEMETRY: "1"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity
  });

  const pending = new Map<string | number, PendingRequest>();
  const summaryParts: string[] = [];
  const skillReadCommands: string[] = [];
  const commandExecutions: string[] = [];
  let observedPrimarySkill: string | null = null;
  let firstAssistantMessage: string | null = null;
  let threadId = "";
  let turnId = "";
  let nextId = 1;
  let finished = false;
  let resolveDone: (() => void) | null = null;
  let rejectDone: ((error: Error) => void) | null = null;

  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
    }
    pending.clear();
    rl.close();
    child.kill("SIGTERM");
    resolveDone?.();
  };

  const fail = (error: Error) => {
    if (finished) {
      return;
    }
    finished = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    rl.close();
    child.kill("SIGTERM");
    rejectDone?.(error);
  };

  const sendNotification = (method: string, params: Record<string, unknown> = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const request = async <T>(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<T> => {
    if (finished) {
      throw new Error(`probe already finished before ${method}`);
    }

    const id = nextId++;
    const response = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

    if (response.error) {
      throw new Error(`${method} failed: ${response.error.message ?? "unknown error"}`);
    }

    return response.result as T;
  };

  rl.on("line", (line) => {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      entry.resolve(msg);
      return;
    }

    if (msg.method === "item/reasoning/summaryTextDelta") {
      const delta = typeof msg.params?.delta === "string" ? msg.params.delta : "";
      if (delta) {
        summaryParts.push(delta);
      }
      return;
    }

    if (msg.method === "item/updated") {
      const item = (msg.params?.item as Record<string, unknown> | undefined) ?? {};
      if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
        firstAssistantMessage = item.text;
      }
      return;
    }

    if (msg.method === "item/started" || msg.method === "item/completed") {
      const item = (msg.params?.item as Record<string, unknown> | undefined) ?? {};
      if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
        firstAssistantMessage = item.text;
      }
      if (item.type === "commandExecution" && typeof item.command === "string") {
        commandExecutions.push(item.command);
        const skill = parseSkillFromCommand(item.command);
        if (skill) {
          skillReadCommands.push(item.command);
          if (!observedPrimarySkill) {
            observedPrimarySkill = skill;
          }
        }
        const max = options.maxCommandExecutions ?? 2;
        if (commandExecutions.length >= max) {
          setTimeout(() => finish(), 250);
        }
      }
      return;
    }

    if (msg.method === "turn/completed") {
      setTimeout(() => finish(), 250);
    }
  });

  child.on("exit", (code, signal) => {
    if (!finished && code !== 0 && signal !== "SIGTERM") {
      fail(new Error(`app-server exited unexpectedly (code=${String(code)}, signal=${String(signal)})`));
    }
  });

  const timeout = setTimeout(() => {
    fail(new Error(`real app-server probe timed out after ${options.timeoutMs ?? 90000}ms`));
  }, options.timeoutMs ?? 90000);

  try {
    await request("initialize", {
      clientInfo: {
        name: "nexus-real-probe",
        version: "0.1.0"
      },
      capabilities: null
    });

    sendNotification("initialized");

    const skillsList = await request<{ data?: Array<{ skills?: Array<{ name?: string }> }> }>(
      "skills/list",
      {
        cwds: [options.cwd],
        forceReload: true
      }
    );

    const availableSkills =
      skillsList.data?.flatMap((entry) => entry.skills?.map((skill) => skill.name ?? "").filter(Boolean) ?? []) ?? [];

    const threadStart = await request<{ thread?: { id?: string } }>("thread/start", {
      developerInstructions: options.developerInstructions ?? ""
    });

    threadId = threadStart.thread?.id ?? "";
    if (!threadId) {
      throw new Error("thread/start did not return a thread id");
    }

    const turnStart = await request<{ turn?: { id?: string } }>(
      "turn/start",
      {
        threadId,
        input: [{ type: "text", text: options.prompt }],
        cwd: options.cwd,
        approvalPolicy: options.approvalPolicy ?? "never",
        sandboxPolicy: options.sandboxPolicy ?? { type: "workspaceWrite" }
      },
      120000
    );

    turnId = turnStart.turn?.id ?? "";
    if (!turnId) {
      throw new Error("turn/start did not return a turn id");
    }

    await done;

    return {
      threadId,
      turnId,
      summary: summaryParts.join(""),
      firstAssistantMessage,
      observedPrimarySkill,
      skillReadCommands,
      commandExecutions,
      skillsList: availableSkills
    };
  } finally {
    clearTimeout(timeout);
    finish();
  }
}
