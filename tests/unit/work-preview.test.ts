import { describe, expect, it, vi } from "vitest";
import { StdioAppServerClient } from "../../src/backends/appserver/client.js";
import { decodeBackendEvent } from "../../src/backends/events.js";
import { allowsToolResult, allowsToolTarget, makeToolPreview, readToolPreview } from "../../src/backends/work-preview.js";

describe("bounded user-visible tool previews", () => {
  it("keeps native title, name and file locations, with bounded diff content", () => {
    const preview = makeToolPreview({name:"replace_file_content",title:"Editing file",args:{TargetFile:"src/a.ts",ReplacementContent:"PRIVATE_IGNORED"},
      locations:[{path:"src/a.ts",line:4}],content:[{type:"diff",path:"src/a.ts",oldText:"let a = 1;",newText:"let a = 2;"}],allowResult:true});
    expect(preview).toEqual({name:"replace_file_content",title:"Editing file",target:"src/a.ts\nsrc/a.ts:4",result:"src/a.ts\nBefore:\nlet a = 1;\nAfter:\nlet a = 2;"});
    expect(JSON.stringify(preview)).not.toContain("PRIVATE_IGNORED");
  });

  it.each([
    "export OPENAI_API_KEY=SYNTHETIC_PRIVATE_VALUE",
    "cat .env.local",
    "cat /tmp/credentials.json",
    "echo $API_TOKEN",
    "printenv",
    "curl --header 'Authorization: Bearer SYNTHETIC_PRIVATE_VALUE' https://example.test",
    "gh auth token"
  ])("suppresses input and subsequent output for a sensitive operation", (command) => {
    const start = makeToolPreview({name:"shell",args:{command}});
    expect(start).toEqual({name:"shell",withheld:true});
    const end = makeToolPreview({prior:start,content:"SYNTHETIC_PRIVATE_VALUE",allowResult:true});
    expect(end).toEqual(start);
    expect(JSON.stringify(end)).not.toContain("SYNTHETIC_PRIVATE_VALUE");
  });

  it("suppresses labelled credentials in results and retained diagnostic previews", () => {
    const preview = makeToolPreview({name:"shell",args:{command:"git status"},content:"OPENAI_API_KEY=SYNTHETIC_PRIVATE_VALUE",allowResult:true});
    expect(preview).toEqual({name:"shell",withheld:true});
    expect(readToolPreview({name:"shell",result:"Authorization: Bearer SYNTHETIC_PRIVATE_VALUE"})).toEqual({name:"shell",withheld:true});
  });

  it("omits opaque MCP results, read bodies, unknown data and oversize content", () => {
    expect(allowsToolResult("read","Read")).toBe(false);
    expect(allowsToolResult("execute","mcp__example__query")).toBe(false);
    expect(allowsToolTarget(undefined,"mcp__example__query")).toBe(false);
    expect(makeToolPreview({name:"Read",args:{file_path:"src/a.ts"},content:"PRIVATE_BODY",allowResult:false})).toEqual({name:"Read",target:"src/a.ts"});
    const large = makeToolPreview({name:"shell",args:{command:"a".repeat(5000)},content:"b".repeat(20000),allowResult:true});
    expect(large.target?.length).toBeLessThanOrEqual(601);
    expect(large.result?.length).toBeLessThanOrEqual(2401);
    expect(large.result?.endsWith("…")).toBe(true);
  });

  it("normalizes Codex notifications at the adapter boundary and retains a partial completion's target", () => {
    const onStreamEvent = vi.fn();
    const client = new StdioAppServerClient({command:"unused",args:[],onStreamEvent});
    const handle = (client as any).handleStreamEvent.bind(client);
    const identity = {threadId:"native",turnId:"turn"};
    handle("item/started",{...identity,item:{id:"call",type:"commandExecution",command:"git status --short",privateField:"PRIVATE_IGNORED"}});
    handle("item/completed",{...identity,item:{id:"call",type:"commandExecution",status:"completed",aggregatedOutput:"M src/a.ts",exitCode:0}});
    const events = onStreamEvent.mock.calls.map(([event])=>event);
    expect(events).toHaveLength(2);
    expect(JSON.parse(events[1].payloadJson).item).toEqual({id:"call",type:"commandExecution",status:"completed",
      preview:{target:"git status --short",result:"Exit code: 0\nM src/a.ts"}});
    expect(JSON.stringify(events)).not.toContain("PRIVATE_IGNORED");
    expect(JSON.stringify(events)).not.toContain("aggregatedOutput");
    expect(decodeBackendEvent({backend:"codex",...events[1]},process.cwd())?.work).toMatchObject({
      text:"Command execution · Completed\ngit status --short\nResult:\nExit code: 0\nM src/a.ts",phase:"final"
    });
  });
});
