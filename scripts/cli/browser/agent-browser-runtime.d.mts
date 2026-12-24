export const AGENT_BROWSER_VERSION: "0.45.0";
export function resolveAgentBrowser(repoRoot?: string): Promise<string>;
export function agentBrowserEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function checkAgentBrowser(repoRoot?: string): Promise<
  | { status: "available"; expectedVersion: string; version: string }
  | { status: "unavailable"; expectedVersion: string; code: string; message: string }
>;
