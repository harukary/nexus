// Offline synthetic HTTP fixture. No listener, backend, credentials or runtime DB.
import { performance } from "node:perf_hooks";
import { createTestApp } from "../../tests/helpers/createTestApp.ts";

const [rows = 1000, parallel = 2, batches = 10] = process.argv.slice(2).map(Number);
if (![rows,parallel,batches].every(n=>Number.isSafeInteger(n) && n>0) || rows>50000 || parallel>8 || batches>100)
  throw new Error("Use 1–50000 rows, 1–8 concurrent requests and 1–100 batches");
const ctx = createTestApp();
try {
  const db = ctx.store.db;
  db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
    INSERT INTO usage_turn_ledger
    (workspace_id,backend_kind,backend_session_id,turn_id,conversation_id,project_id,started_at,updated_at,token_metrics_kind,
      uncached_input_tokens,output_tokens,weighted_tokens)
    SELECT 'default','claude','s'||(n%101),'turn'||n,'c'||(n%101),'p'||(n%3),
      strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01', n||' minutes'),
      strftime('%Y-%m-%dT%H:%M:%fZ','2025-01-01', n||' minutes'),'exact',1,4,21 FROM seq`).run(rows);
  for (const route of ["summary","threads"]) {
    const times = [];
    let bytes, peakRss = process.memoryUsage.rss();
    const call = async () => {
      const start = performance.now();
      const res = await ctx.app.inject({method:"GET",url:"/api/monitoring/analytics/"+route+"?range=all",
        headers:{authorization:"Bearer test-token"}});
      if (res.statusCode !== 200) throw new Error("Fixture failed");
      times.push(performance.now() - start);
      peakRss = Math.max(peakRss,process.memoryUsage.rss());
      bytes = res.rawPayload.length;
    };
    await call();
    times.length = 0;
    for (let i=0;i<batches;i++) await Promise.all(Array.from({length:parallel},call));
    times.sort((a,b)=>a-b);
    const percentile = p => +times[Math.ceil(p*times.length)-1].toFixed(2);
    console.log(JSON.stringify({route,rows,parallel,requests:times.length,bytes,p50Ms:percentile(.5),
      p95Ms:percentile(.95),sampledProcessRssMiB:Math.round(peakRss/1048576)}));
  }
} finally { await ctx.close(); }
