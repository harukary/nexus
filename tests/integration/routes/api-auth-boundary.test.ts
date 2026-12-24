import { expect, it, vi } from "vitest";

import { createTestApp } from "../../helpers/createTestApp.js";

const protectedReads = [
  "/api/health",
  "/api/settings",
  "/api/automation/settings",
  "/api/heartbeat/settings",
  "/api/secrets/status",
  "/api/codex/web-search-mode",
  "/api/context/prompts?scope=shared",
  "/api/context/prompts/entry?scope=user&name=foo",
  "/api/skills?backend=codex",
  "/api/codex/mcp/servers",
  "/api/conversations/models?backend=codex",
  "/api/codex/config",
  "/api/context/agents",
  "/api/automation/definitions",
  "/api/monitoring/overview",
  "/api/monitoring/turns",
  "/api/monitoring/incidents",
  "/api/monitoring/backends",
  "/api/monitoring/models",
  "/api/logs",
  "/api/conversations",
  "/api/conversations/thread-1/messages",
  "/api/conversations/resolve-native-session?sessionId=thread-1",
  "/api/conversations/thread-1/local-file-scope"
];

const protectedMutations = [
  { method: "POST", url: "/api/conversations/thread-1/interactions/req-test-1/resolve", payload: { kind: "approval", decision: "accept" } },
  { method: "POST", url: "/api/tasks", payload: { command: ["echo", "hi"], conversationId: "dm:1" } },
  { method: "PUT", url: "/api/context/prompts/entry?scope=user&name=foo", payload: {content:"example",expectedRevision:null} },
  { method: "DELETE", url: "/api/context/prompts/entry?scope=user&name=foo", payload: {confirm:true,expectedRevision:"a".repeat(64)} },
  { method: "PUT", url: "/api/settings", payload: { model: "x", webSearchMode: "cached" } },
] as const;

it("rejects unauthenticated requests across administrative API surfaces", async () => {
  const ctx = createTestApp();
  try {
    for (const url of protectedReads) {
      const response = await ctx.app.inject({ method: "GET", url });
      expect(response.statusCode, `GET ${url}`).toBe(401);
    }
    for (const request of protectedMutations) {
      const response = await ctx.app.inject(request);
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(401);
    }
  } finally {
    await ctx.close();
  }
});

it("does not expose removed Discord or approval-based restart endpoints",async()=>{
  const ctx=createTestApp();
  try {
    for(const url of ["/api/channels/discord/inbound","/api/providers/discord/events","/api/channels/discord/interaction","/api/system/restart/request","/api/settings/change-requests","/api/approvals/action"]){
      expect((await ctx.app.inject({method:"POST",url,headers:{authorization:"Bearer test-token"},payload:{}})).statusCode).toBe(404);
    }
    for(const url of ["/api/monitoring/queue","/api/review/status"]){
      expect((await ctx.app.inject({method:"GET",url,headers:{authorization:"Bearer test-token"}})).statusCode).toBe(404);
    }
  } finally {await ctx.close();}
});

it("does not expose the retired Web client or native operation bypasses", async () => {
  const submitApproval = vi.fn(async () => {});
  const replyQuestion = vi.fn(async () => true);
  const rejectQuestion = vi.fn(async () => true);
  const ctx = createTestApp({ backend: { submitApproval, replyQuestion, rejectQuestion } });
  try {
    const headers = { authorization: "Bearer test-token" };
    for (const url of ["/", "/ui/app.js", "/api/stream", "/api/approvals/pending", "/api/backend/questions?backend=opencode", "/api/backend/providers?backend=opencode", "/api/codex/models", "/api/codex/apps", "/api/codex/usage", "/api/codex/app-server/status", "/api/codex/skills", "/api/sqlite/databases", "/api/sqlite/databases/test/tables", "/api/sqlite/databases/test/tables/example/rows"]) {
      expect((await ctx.app.inject({ method: "GET", url, headers })).statusCode, url).toBe(404);
    }
    for (const url of ["/api/stream/session", "/api/approvals/test/accept", "/api/approvals/test/decline", "/api/backend/questions/test/reply", "/api/backend/questions/test/reject", "/api/backend/providers/test/oauth/authorize", "/api/backend/providers/test/oauth/callback", "/api/codex/skills", "/api/codex/conversations/resume", "/api/codex/app-server/restart", "/api/codex/config/value", "/api/codex/web-search-mode/sync"]) {
      expect((await ctx.app.inject({ method: "POST", url, headers, payload: {} })).statusCode, url).toBe(404);
    }
    for (const method of ["PUT", "DELETE"] as const) {
      expect((await ctx.app.inject({ method, url: "/api/backend/providers/test/auth", headers, payload: {} })).statusCode).toBe(404);
    }
    expect(submitApproval).not.toHaveBeenCalled();
    expect(replyQuestion).not.toHaveBeenCalled();
    expect(rejectQuestion).not.toHaveBeenCalled();
    expect((await ctx.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  } finally {
    await ctx.close();
  }
});
