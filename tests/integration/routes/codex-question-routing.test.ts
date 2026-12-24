import { expect, it, vi } from "vitest";
import { createTestApp } from "../../helpers/createTestApp.js";

it("routes native question answers back to Codex", async () => {
  const replyQuestion=vi.fn(async()=>true);
  const ctx=createTestApp({backend:{
    listConfiguredBackends:()=>["codex","opencode"],
    listPendingQuestions:async(input)=>input?.backend==="codex"?[{
      id:"codex-request",threadId:"codex-session",prompts:[{header:"Choice",question:"Pick one",options:[{label:"A",description:"First"}]}]
    }]:[],replyQuestion
  }});
  const conversationId="conv_question";
  ctx.store.conversations.ensure("default",conversationId);
  ctx.store.upsertBackendSession({workspaceId:"default",conversationId,backendKind:"codex",backendSessionId:"codex-session"});
  try {
    const headers={authorization:"Bearer test-token"};
      const interactions=await ctx.app.inject({method:"GET",url:"/api/conversations/"+encodeURIComponent(conversationId)+"/interactions",headers});
      expect(interactions.json().interactions).toContainEqual(expect.objectContaining({id:"codex-request",backend:"codex"}));
    const result=await ctx.app.inject({method:"POST",headers,
      url:"/api/conversations/"+encodeURIComponent(conversationId)+"/interactions/"+encodeURIComponent("codex-request")+"/resolve",
      payload:{kind:"question",decision:"answer",expectedRevision:0,answers:[["A"]]}
    });
    expect(result.statusCode).toBe(200);
    expect(replyQuestion).toHaveBeenCalledExactlyOnceWith({backend:"codex",requestId:"codex-request",answers:[["A"]]});
  } finally {await ctx.close();}
});
