import { afterEach, describe, expect, it } from "vitest";

import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

describe("cron routes (read-only)", () => {
  const contexts: TestAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
  });

  function authedGet(ctx: TestAppContext, url: string) {
    return ctx.app.inject({
      method: "GET",
      url,
      headers: { authorization: "Bearer test-token" }
    });
  }

  it("reports unavailable Automation runtime without reviving retired Cron management",async()=>{
    const ctx=createTestApp();
    contexts.push(ctx);
    const headers={authorization:"Bearer test-token"};
    expect((await authedGet(ctx,"/api/automation/definitions")).statusCode).toBe(503);
    expect((await ctx.app.inject({method:"POST",url:"/api/automation/definitions",headers,payload:{}})).statusCode).toBe(503);
    for(const url of ["/api/cron/status","/api/cron/jobs"]){
      expect((await authedGet(ctx,url)).statusCode).toBe(404);
    }
    expect((await ctx.app.inject({method:"POST",url:"/api/cron/jobs",headers,payload:{}})).statusCode).toBe(404);
  });
});
