import type { ConversationEvent } from "./types";

export type SseConnectionState = "connecting" | "connected" | "reconnecting" | "offline" | "revoked";

export interface ParsedSseFrame {
  id?: string;
  event?: string;
  data: string;
}

export class SseLineParser {
  private buffer = "";
  private currentId: string | undefined;
  private currentEvent: string | undefined;
  private currentData: string[] = [];

  push(chunk: string): ParsedSseFrame[] {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const frames: ParsedSseFrame[] = [];
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line === "") {
        if (this.currentData.length > 0) {
          frames.push({
            ...(this.currentId !== undefined ? { id: this.currentId } : {}),
            ...(this.currentEvent !== undefined ? { event: this.currentEvent } : {}),
            data: this.currentData.join("\n")
          });
        }
        this.currentId = undefined;
        this.currentEvent = undefined;
        this.currentData = [];
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon >= 0 ? line.slice(0, colon) : line;
        let value = colon >= 0 ? line.slice(colon + 1) : "";
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "id") this.currentId = value;
        else if (field === "event") this.currentEvent = value;
        else if (field === "data") this.currentData.push(value);
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
    return frames;
  }
}

export interface ConversationSseOptions {
  origin: string;
  token: string;
  conversationId: string;
  initialSeq: number;
  onEvent: (event: ConversationEvent) => void;
  onStateChange: (state: SseConnectionState) => void;
  onUnauthorized?: () => void;
  /** Called when the stream is closed for security reasons (e.g. unexpected redirect). */
  onSecurityError?: (status: number) => void;
  fetchImpl?: typeof fetch;
}

export class ConversationSseClient {
  private lastSeq: number;
  private closed = false;
  private paused = false;
  private controller: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;

  constructor(private readonly options: ConversationSseOptions) {
    this.lastSeq = Math.max(0, options.initialSeq);
  }

  start(): void {
    if (this.closed) return;
    this.paused = false;
    void this.connect();
  }

  pause(): void {
    this.paused = true;
    this.abortInFlight();
  }

  resume(): void {
    if (this.closed || !this.paused) return;
    this.paused = false;
    this.attempt = 0;
    void this.connect();
  }

  close(): void {
    this.closed = true;
    this.abortInFlight();
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  private abortInFlight(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.paused) return;
    this.options.onStateChange("reconnecting");
    const baseDelayMs = Math.min(15_000, 1000 * Math.pow(2, this.attempt));
    const delayMs = Math.round(baseDelayMs * (0.8 + Math.random() * 0.4));
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (this.closed || this.paused) return;
    this.abortInFlight();
    this.options.onStateChange(this.attempt === 0 ? "connecting" : "reconnecting");

    const controller = new AbortController();
    this.controller = controller;
    const fetchFn = this.options.fetchImpl ?? fetch;
    const url = `${this.options.origin}/api/conversations/${encodeURIComponent(this.options.conversationId)}/stream?after=${this.lastSeq}`;

    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          Accept: "text/event-stream",
          "Last-Event-ID": String(this.lastSeq)
        },
        // Never let the platform follow redirects with the Bearer token attached.
        redirect: "manual",
        signal: controller.signal
      });

      if (this.closed || this.paused || this.controller !== controller) return;

      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        // A redirect on the authenticated stream is treated as a TLS/security failure:
        // stop instead of retrying so credentials are never re-sent toward the redirect target.
        this.options.onStateChange("offline");
        this.options.onSecurityError?.(response.status);
        this.close();
        return;
      }

      if (response.status === 401) {
        this.options.onStateChange("revoked");
        this.options.onUnauthorized?.();
        this.close();
        return;
      }

      if (!response.ok || !response.body) {
        this.scheduleReconnect();
        return;
      }

      this.attempt = 0;
      this.options.onStateChange("connected");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseLineParser();
      const idleTimeoutMs = 45_000;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!this.closed && !this.paused && this.controller === controller) {
            controller.abort();
          }
        }, idleTimeoutMs);
      };

      resetIdleTimer();
      try {
        while (!this.closed && !this.paused && this.controller === controller) {
          const { done, value } = await reader.read();
          if (done) break;
          resetIdleTimer();
          const text = decoder.decode(value, { stream: true });
          const frames = parser.push(text);
          for (const frame of frames) {
            if (this.closed || this.controller !== controller) return;
            try {
              const event = JSON.parse(frame.data) as ConversationEvent;
              if (typeof event.seq === "number" && (event.type === "sync.reset_required" || event.seq > this.lastSeq)) {
                this.lastSeq = event.seq;
                this.options.onEvent(event);
              }
            } catch {
              // Ignore non-JSON frames safely.
            }
          }
        }
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }

      if (!this.closed && !this.paused) {
        this.scheduleReconnect();
      }
    } catch {
      if (!this.closed && !this.paused && this.controller === controller) {
        this.options.onStateChange("offline");
        this.scheduleReconnect();
      }
    }
  }
}
