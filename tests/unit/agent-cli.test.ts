import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const run = (name: string, ...args: string[]) => spawnSync("bin/" + name, args, { encoding: "utf8" });

it("separates host and agent Goal commands", () => {
  expect(run("nexusctl","help","goal").stdout).toContain("nexusctl goal pause");
  const agent = run("nexus","help","goal");
  expect(agent.stdout).toContain("nexus goal update");
  expect(agent.stdout).not.toContain("pause");
  const invalid = run("nexus","goal","update","--status","active");
  expect(invalid.status).toBe(2);
  expect(invalid.stderr).toContain("complete or blocked");
});

it.each(["browser","mobile","computer","task","subagent","thread","history","secrets"])("documents nexus %s", tool => {
  const help = run("nexus",tool,"--help");
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("nexus " + tool);
});

it.each(["notion","revenuecat"])("dispatches enabled %s through the shared TSX launcher", tool => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-cli-dispatch-"));
  try {
    const home=path.join(root,"home"), bin=path.join(root,"bin"), cwd=path.join(root,"caller");
    for(const dir of [home,bin,cwd,path.join(home,"opencode")]) fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(home,"opencode","opencode.jsonc"),"{}");
    fs.writeFileSync(path.join(bin,"pnpm"), '#!/bin/sh\ncase "$3" in\n  scripts/config-cli.ts) exit 0 ;;\n  src/integrations/*/cli.ts) printf "%s\\n" "$3" "$OPENCODE_CONFIG" "$NEXUS_CALLER_CWD" "$4" ;;\n  *) exit 99 ;;\nesac\n',{mode:0o700});
    const result=spawnSync(path.resolve("bin/nexus"),[tool,"status"],{
      cwd,encoding:"utf8",env:{HOME:home,NEXUS_HOME:home,OPENCODE_HOME:path.join(home,"opencode"),PATH:bin+":"+process.env.PATH}
    });
    expect(result.status,result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["src/integrations/"+tool+"/cli.ts",path.join(home,"opencode","opencode.jsonc"),fs.realpathSync(cwd),"status"]);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

it("prints static help without requiring writable temporary files",()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-help-sandbox-"));
  try{
    for(const [name,args] of [["nexus",["help","task"]],["nexusctl",["help","goal"]]] as const){
      const program=path.resolve("bin/"+name);
      const env={...process.env,NEXUS_HOME:tmp,TMPDIR:path.join(tmp,"missing"),TMP:path.join(tmp,"missing"),TEMP:path.join(tmp,"missing")};
      const sandbox=process.platform==="darwin"&&fs.existsSync("/usr/bin/sandbox-exec");
      const result=spawnSync(sandbox?"/usr/bin/sandbox-exec":"/bin/bash",sandbox?["-p","(version 1)(allow default)(deny file-write*)","/bin/bash",program,...args]:[program,...args],{env,encoding:"utf8"});
      expect(result.status,result.stderr).toBe(0);
      expect(result.stdout).toContain("Usage:");
      if(name==="nexus"){
        expect(result.stdout).toContain("thread_preflight / not_sent");
        expect(result.stdout).toContain("Tasks execute with Host OS authority");
      }
    }
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});

it("keeps client and QA pairing on the host", () => {
  expect(run("nexusctl","help","pair").stdout).toContain("nexusctl pair --local");
  expect(run("nexusctl","help","mobile").stdout).toContain("nexusctl mobile pair --to");
  expect(run("nexus","help","mobile").stdout).not.toContain("mobile pair --to");
  expect(run("nexusctl","help","browser").stdout).toContain("nexusctl browser login");
});

it.each([
  ["nexus","agent","task","list"], ["nexus","goal","pause"], ["nexus","pair"],
  ["nexus","mobile","pair"], ["nexus","browser","profile","login"], ["nexus","subagents","models"],
  ["nexus","subagent","definition-save"], ["nexusctl","task","list"], ["nexusctl","mobile","doctor"],
  ["nexusctl","subagents","run"], ["nexusctl","goal","get"], ["nexusctl","secrets","check","KEY"]
])("rejects the wrong CLI route %s %s", (name,...args) => {
  expect(run(name,...args).status).toBe(2);
});
