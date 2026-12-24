import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {describe,expect,it} from "vitest";
import {nexusConfigSchema,writeNexusConfig} from "../../src/config/product-config.js";
import {readSharedMcpRegistry,syncNativeMcp} from "../../src/context/shared-mcp.js";

const repo=path.resolve(".");
describe("MCP management CLI",()=>{
  it("uses the exact host registry and published OAuth scope, and requires explicit removal",()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-mcp-cli-")));
    const home=path.join(root,"runtime"),context=path.join(root,"context"),userRoot=path.join(context,"user");
    const homes={codex:path.join(root,"codex"),claude:path.join(root,"claude"),opencode:path.join(root,"opencode")};
    const executable=path.join(root,"fixture-native"),receipt=path.join(root,"receipt.json");
    const fakeSource=`#!/usr/bin/env node
const fs=require("node:fs");
fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify({argv:process.argv.slice(2),codexHome:process.env.CODEX_HOME??null,
claudeHome:process.env.CLAUDE_CONFIG_DIR??null,opencodeHome:process.env.OPENCODE_CONFIG_DIR??null,
otherMcpSecret:Boolean(process.env.FIXTURE_MCP_TOKEN),daemonSecret:Boolean(process.env.GATEWAY_AUTH_TOKEN)}));
`;
    try{
      for(const dir of [home,context,...Object.values(homes)])fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(executable,fakeSource,{mode:0o700});
      const config=nexusConfigSchema.parse({backends:{default:"codex",
        codex:{enabled:true,command:executable},claude:{enabled:true,command:executable},
        opencode:{enabled:true,command:executable},antigravity:{enabled:false}}});
      writeNexusConfig(path.join(home,"config.jsonc"),config);
      const env:NodeJS.ProcessEnv={...process.env,HOME:root,NEXUS_HOME:home,NEXUS_CONTEXT_HOME:context,
        CODEX_HOME:homes.codex,CLAUDE_HOME:homes.claude,OPENCODE_HOME:homes.opencode,
        GATEWAY_AUTH_TOKEN:"fixture-daemon",FIXTURE_MCP_TOKEN:"fixture-token",CODEX_COMMAND:executable,
        CLAUDE_COMMAND:executable,OPENCODE_COMMAND:executable};
      function run(args:string[],throughWrapper=false){
        // Exercise the real shell routing on representative registry commands and
        // each successful native login. The remaining cases exercise the same
        // CLI entrypoints without repeatedly booting pnpm or re-reading the wrapper config.
        let command=process.execPath;
        let argv=["--import","tsx","scripts/shared-mcp-cli.ts",...args];
        if(throughWrapper){
          command=path.join(repo,"bin/nexusctl");
          argv=["mcp",...args];
        }else if(args[0]==="login"){
          const [,backend,name]=args;
          if(args.length!==3||!backend||!name)throw new Error("Incomplete native MCP test fixture");
          argv=["--import","tsx","scripts/mcp-native-command.ts",backend,executable,"mcp",backend==="opencode"?"auth":"login",name];
        }
        const result=spawnSync(command,argv,{cwd:repo,env,encoding:"utf8",timeout:30_000});
        if(result.error)throw result.error;
        return result;
      }
      function accepted(result:ReturnType<typeof run>){
        expect(result.status,result.stderr).toBe(0);return result.stdout.trim();
      }
      function good(...args:string[]){return accepted(run(args));}
      function denied(code:string,...args:string[]){
        const result=run(args);expect(result.status).not.toBe(0);expect(result.stderr).toContain(code);
      }
      denied("exactly one backend","add","oauth","https://example.com/mcp","--backends","codex,claude");
      const oauth=JSON.parse(accepted(run(["add","oauth","https://example.com/mcp","--backends","codex"],true))).id as string;
      const claudeOauth=JSON.parse(good("add","oauth","https://example.com/mcp","--backends","claude")).id as string;
      const opencodeOauth=JSON.parse(good("add","oauth","https://example.com/mcp","--backends","opencode")).id as string;
      good("add","bearer","https://private.example.com/mcp","--bearer-token-env","FIXTURE_MCP_TOKEN","--backends","codex");
      const antigravityConfig = path.join(userRoot, "config", "antigravity", "mcp_config.json");
      fs.mkdirSync(path.dirname(antigravityConfig), { recursive: true });
      fs.writeFileSync(antigravityConfig, JSON.stringify({ mcpServers: { bearer: { command: "native-mcp" } } }));
      const beforeShare = readSharedMcpRegistry(userRoot);
      denied("native_mcp_name_conflict","share");
      denied("native_mcp_name_conflict","share","--apply");
      expect(readSharedMcpRegistry(userRoot)).toEqual(beforeShare);
      good("add-local","local","--backends","claude","--","/bin/echo","private-fixture");
      good("add","scoped","https://example.com/scoped","--backends","claude");
      denied("unique MCP server name","add","oauth","https://other.example.com","--backends","codex");
      const listed=accepted(run(["list"],true));
      expect(JSON.parse(listed).connections.find((s:{id:string})=>s.id===oauth).backends.codex).toBe("pending");
      expect(listed).not.toContain("private.example.com");expect(listed).not.toContain("FIXTURE_MCP_TOKEN");expect(listed).not.toContain("private-fixture");
      denied("shared_mcp_server_not_found","login","codex","missing");
      denied("shared_mcp_publication_required","login","codex","oauth");
      denied("shared_mcp_native_oauth_not_applicable","login","codex","bearer");
      denied("shared_mcp_server_not_found","login","codex","scoped");
      denied("shared_mcp_native_oauth_not_applicable","login","claude","local");
      expect(fs.existsSync(receipt)).toBe(false);
      syncNativeMcp(userRoot,homes);
      expect(JSON.parse(good("list")).connections.find((s:{id:string})=>s.id===oauth).backends.codex).toBe("configured");
      for(const backend of ["codex","claude","opencode"]){
        accepted(run(["login",backend,"oauth"],true));
        const observation=JSON.parse(fs.readFileSync(receipt,"utf8"));
        expect(observation.argv).toEqual(["mcp",backend==="opencode"?"auth":"login","oauth"]);
        expect(observation.otherMcpSecret).toBe(false);expect(observation.daemonSecret).toBe(false);
        expect(observation[backend+"Home"]).toBe(homes[backend as keyof typeof homes]);
      }
      fs.unlinkSync(receipt);
      good("disable",claudeOauth);
      denied("shared_mcp_server_disabled","login","claude","oauth");
      good("enable",claudeOauth);
      // Drift in an owned native entry must not authorize a different URL.
      const claudeFile=path.join(homes.claude,".claude.json");
      const native=JSON.parse(fs.readFileSync(claudeFile,"utf8"));
      native.mcpServers.oauth.url="https://wrong.example.com/mcp";
      fs.writeFileSync(claudeFile,JSON.stringify(native));
      denied("shared_mcp_publication_required","login","claude","oauth");
      expect(fs.existsSync(receipt)).toBe(false);
      denied("--confirm true","remove",oauth);
      expect(readSharedMcpRegistry(userRoot).connections[oauth]).toBeDefined();
      denied("mcp_disable_required","remove",oauth,"--confirm","true");
      for(const connection of [oauth,claudeOauth,opencodeOauth]){
        good("disable",connection);
        good("remove",connection,"--confirm","true");
      }
      expect(Object.values(readSharedMcpRegistry(userRoot).connections).map(c=>c.label).sort()).toEqual(["bearer","local","scoped"]);
      denied("shared_mcp_server_not_found","login","codex","oauth");
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  },120_000);
});
