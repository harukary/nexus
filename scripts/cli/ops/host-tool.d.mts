export function buildHostRequest(argv: string[]): {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  endpoint: string;
  body?: Record<string, unknown>;
  timeoutMs?: number;
  pretty: boolean;
};
