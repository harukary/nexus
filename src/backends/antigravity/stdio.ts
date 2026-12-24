import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

type Params = Record<string, unknown>;
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout };
export type AcpResponse = { result: unknown } | { error: Error };
/** A one-shot response to a native request, confirmed only at the local write boundary. */
export type AcpResponder = (result: unknown) => Promise<void>;
export class AcpRpcError extends Error {
  constructor(readonly code: number) {
    super("Antigravity ACP request failed");
  }
}

export class AcpStdioConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private buffer = "";
  closed = false;

  constructor(input: {
    command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
    onNotification: (method: string, params: unknown) => void;
    onRequest: (method: string, params: unknown, respond: AcpResponder) => Promise<void>;
  }) {
    this.child = spawn(input.command, input.args, { cwd: input.cwd, env: input.env, stdio: "pipe" });
    this.child.stderr.resume(); // Native diagnostics may contain account data.
    this.child.stdin.on("error", () => this.close());
    this.child.stdout.on("error", () => this.close());
    this.child.on("error", () => this.close());
    this.child.on("close", () => this.close());
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.closed) return;
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0 && !this.closed) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        try {
          if (line.length > 8_000_000) throw new Error();
          const msg = JSON.parse(line);
          if (msg?.jsonrpc !== "2.0") throw new Error();
          if (typeof msg.method === "string") {
            if (typeof msg.id === "string" || typeof msg.id === "number") {
              const id = msg.id;
              let claimed = false;
              const respond: AcpResponder = async result => {
                if (claimed) throw new Error("Antigravity ACP response already claimed");
                claimed = true;
                await this.reply({ id, result });
              };
              void input.onRequest(msg.method, msg.params, respond).catch(async () => {
                // An attempted response may have reached the agent. Never send
                // a second response (including an error) for that request.
                if (claimed) return;
                claimed = true;
                await this.reply({ id, error: { code: -32601, message: "Request not supported" } });
              }).catch(() => this.close());
            } else {
              input.onNotification(msg.method, msg.params);
            }
          } else if (typeof msg.id === "number") {
            const pending = this.pending.get(msg.id);
            if (!pending) continue;
            this.pending.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.error) pending.reject(new AcpRpcError(typeof msg.error.code === "number" ? msg.error.code : -32603));
            else if ("result" in msg) pending.resolve(msg.result);
            else pending.reject(new AcpRpcError(-32603));
          }
        } catch {
          this.close();
        }
      }
      if (this.buffer.length > 8_000_000) this.close();
    });
  }

  request(method: string, params: Params, timeoutMs: number | null = 15_000, received?: (response: AcpResponse) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // Prompt handoffs must be processed before the next session/update in the same stdout chunk.
      const settle = (response: AcpResponse) => {
        try { received?.(response); } catch (error) { reject(error); return; }
        if ("error" in response) reject(response.error);
        else resolve(response.result);
      };
      if (this.closed) return settle({ error: new Error("Antigravity ACP disconnected") });
      const id = ++this.nextId;
      const timer = timeoutMs === null ? undefined : setTimeout(() => this.close(), timeoutMs);
      this.pending.set(id, { resolve: (result) => settle({ result }), reject: (error) => settle({ error }), ...(timer ? { timer } : {}) });
      void this.reply({ id, method, params }).catch(() => this.close());
    });
  }

  notify(method: string, params: Params): void {
    void this.reply({ method, params }).catch(() => this.close());
  }

  private reply(message: Params): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("Antigravity ACP disconnected"));
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n", error => {
          if (error || this.closed) {
            this.close();
            reject(error ?? new Error("Antigravity ACP disconnected"));
          } else resolve();
        });
      } catch (error) {
        this.close();
        reject(error);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Antigravity ACP disconnected"));
    }
    this.pending.clear();
    this.child.stdin.destroy();
    this.child.kill("SIGKILL");
  }
}
