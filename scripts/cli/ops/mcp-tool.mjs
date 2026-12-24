#!/usr/bin/env node
import { buildGatewayEnv, fail, loadNexusDotenv, requestJson } from "../lib/cli-common.mjs";

function usage() {
  console.log(`Usage:
  nexusctl mcp reload [--pretty]
  nexusctl mcp status [--pretty]
  nexusctl mcp status codex [--pretty]
  nexusctl mcp native-status [--pretty]
  nexusctl mcp native-login <connection-id> <codex|claude|opencode>
  nexusctl mcp remove-definition <connection-id> --confirm true

Environment:
  GATEWAY_AUTH_TOKEN (required)
  NEXUS_BASE_URL (default: http://127.0.0.1:${process.env.GATEWAY_PORT ?? "18889"})
`);
}

function printJson(value, flags = {}) {
  console.log(JSON.stringify(value, null, flags.pretty === "true" ? 2 : 0));
}

function parsePositionalOnly(argv) {
  const positional = [];
  let pretty = false;
  for (const token of argv) {
    if (token.startsWith("--")) {
      if (token === "--pretty") {
        pretty = true;
        continue;
      }
      fail(`Unknown flag: ${token}`);
    }
    positional.push(token);
  }
  return { positional, pretty };
}

const { dotenv } = loadNexusDotenv();
const env = buildGatewayEnv(dotenv);

async function request(method, endpoint) {
  return requestJson({ method, endpoint, env });
}

async function main() {
  const args=process.argv.slice(2);
  const command=args[0];
  if(command==="native-status"||command==="native-login"||command==="remove-definition"){
    const call=(method,endpoint,body)=>requestJson({method,endpoint,env,body,sensitive:true,timeoutMs:60000});
    if(command==="native-status"){
      const result=await call("GET","/api/mcp/native/status");
      printJson(result,{pretty:"true"});
      return;
    }
    const id=args[1];
    if(!/^mcp_[a-f0-9]{32}$/.test(id??""))fail("Invalid MCP connection identifier.");
    const current=await call("GET","/api/mcp/connections");
    if(command==="native-login"){
      const backend=args[2];
      if(!["codex","claude","opencode"].includes(backend??"")||args.length!==3)fail("Usage: nexusctl mcp native-login <connection-id> <codex|claude|opencode>");
      const result=await call("POST","/api/mcp/native/login",{connectionId:id,backend,expectedRevision:current.revision});
      printJson(result,{pretty:"true"});
      return;
    }
    if(args.length!==4||args[2]!=="--confirm"||args[3]!=="true")fail("Invalid arguments; review MCP help.");
    const result=await call("POST","/api/mcp/connections/"+id+"/remove",{expectedRevision:current.revision,confirm:true});
    printJson(result,{pretty:"true"});
    return;
  }
  const { positional, pretty } = parsePositionalOnly(args);

  if (!command || command === "help" || command === "-h" || command === "--help") {
    usage();
    return;
  }

  if (command === "status" && positional.length === 1) {
    printJson(await request("GET", "/api/mcp/connections?check=true"), { pretty: pretty ? "true" : "false" });
    return;
  }
  if (command === "status" && positional[1] === "codex" && positional.length === 2) {
    const servers = [];
    let cursor;
    do {
      const result = await request("GET", `/api/codex/mcp/servers${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      servers.push(...result.data.map(server => ({ name: server.name, authStatus: server.authStatus, toolCount: Object.keys(server.tools ?? {}).length })));
      cursor = result.nextCursor;
    } while (cursor);
    printJson({ backend: "codex", statusScope: "runtime", servers }, { pretty: pretty ? "true" : "false" });
    return;
  }

  if (command !== "reload" || positional.length !== 1) {
    fail(`Unknown command: ${command}`);
  }

  await request("POST", "/api/codex/mcp/reload");
  printJson({ status: "reloaded" }, { pretty: pretty ? "true" : "false" });
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
