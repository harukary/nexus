import { expect, it, vi } from "vitest";
import { createTestApp } from "../../helpers/createTestApp.js";
import { buildUsageRequest } from "../../../scripts/cli/ops/usage-tool.mjs";
import { NexusApiClient } from "../../../apps/packages/client/src/client.js";

it("matches CLI and app client totals, UTC days and top-N denominators on one Host", async () => {
  const ctx = createTestApp();
  try {
    const now = Date.parse("2026-11-01T08:30:00Z");
    const from = new Date(now - 86400000).toISOString();
    const to = new Date(now).toISOString();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const insert = ctx.store.db.prepare(`INSERT INTO usage_turn_ledger
      (workspace_id,backend_kind,backend_session_id,turn_id,conversation_id,project_id,bot_id,bot_role,
       started_at,updated_at,token_metrics_kind,uncached_input_tokens,output_tokens,weighted_tokens)
      VALUES ('default','codex',?,'turn',?,'p',?,?,?,?,'exact',1,4,21)`);
    for (let i = 0; i < 52; i++) {
      const date = i === 0 ? "2026-10-31T08:29:59.999Z" : i <= 20 ? from : to;
      insert.run("s" + i,"c" + i, i <= 20 ? "b" : null,i <= 20 ? "work" : null,date,date);
    }
    const headers = { authorization:"Bearer test-token" };
    const read = async url => {
      const res = await ctx.app.inject({method:"GET",url,headers});
      expect(res.statusCode).toBe(200);
      return res;
    };
    const client = new NexusApiClient({origin:"http://127.0.0.1",allowLoopbackHttp:true,token:"test-token",
      fetchImpl:async input => {
        const url = new URL(input.url ?? input);
        const res = await read(url.pathname + url.search);
        return new Response(res.body, {headers:{"content-type":"application/json"}});
      }});
    const cli = (await read(buildUsageRequest(["summary","--from",from,"--to",to,"--project","p","--json"]).endpoint)).json();
    const app = await client.getUsageAnalyticsSummary({range:"24h",projectId:"p"});
    expect(app.totals).toEqual(cli.totals);
    expect(app.totals.turns).toBe(51);
    expect(app.byProject[0].totals.turns).toBe(51);
    expect(app.attribution.find(row=>row.kind==="bot").totals.turns).toBe(20);
    expect(app.daily.map(d=>[d.date,d.turns])).toEqual([["2026-10-31",20],["2026-11-01",31]]);
    const today = await client.getUsageAnalyticsSummary({from:"2026-11-01T00:00:00Z",to});
    expect(today.totals.turns).toBe(31);
    for (const limit of [30,50]) {
      const list = await client.listThreadUsageAnalytics({range:"24h",projectId:"p",sort:"cost",limit});
      expect(list.totalCount).toBe(51);
      expect(list.items).toHaveLength(limit);
    }
  } finally {
    vi.restoreAllMocks();
    await ctx.close();
  }
});
