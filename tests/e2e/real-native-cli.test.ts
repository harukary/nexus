import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {describe,expect,it,vi} from "vitest";
import {ClaudeCliClient} from "../../src/backends/claude/client.js";
import {createClaudeBackendAdapter} from "../../src/backends/adapters/claude.js";
import {ConversationEventProjector} from "../../src/conversations/events.js";
import {safeChildEnvironment} from "../../src/config/child-env.js";
import {resolveRuntimeEnv} from "../../src/config/runtime-env.js";
import {CronRuntime} from "../../src/runtime/cron-runtime.js";
import {createTestApp,type TestAppContext} from "../helpers/createTestApp.js";
import type {AgentBackendPort} from "../../src/backends/port.js";

const live=process.env.REAL_NATIVE_CLI_E2E==="1"?it:it.skip;
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";

describe("native Thread administration CLI",()=>{
  live("executes a bounded, user-authorized local fixture through real Claude without live Nexus mutations",async()=>{
    const cli=path.resolve("bin/nexusctl");
    const agent=path.resolve("bin/nexus");
    // Native login stays in the configured Claude home. Every Nexus operation
    // below uses a separate temporary installation, random loopback port and
    // synthetic credential. Do not copy provider credentials into the fixture.
    const paths=JSON.parse(execFileSync(cli,["paths"],{encoding:"utf8"}));
    const {envRaw}=resolveRuntimeEnv();
    let adapter:AgentBackendPort|undefined;
    let projector:ConversationEventProjector|undefined;
    const unexpectedDispatch=vi.fn(async()=>{throw new Error("Unmatched fixture must not dispatch");});
    const ctx:TestAppContext=createTestApp({
      env:{AGENT_BACKEND:"claude"},
      backend:{
        kind:"claude",listConfiguredBackends:()=>["claude"],
        sendUserMessage:input=>adapter!.sendUserMessage({...input,overrides:{cwd:ctx.env.CODEX_WORKSPACE_PATH,model:"haiku"}}),
        waitUntilThreadIdle:input=>adapter!.waitUntilThreadIdle(input),
        getActiveTurn:input=>adapter!.getActiveTurn!(input)
      },
      onConversationSendAccepted:value=>projector?.onAccepted(value),
      createCronRuntime:deps=>new CronRuntime({...deps,enabled:false,workspaceId:"default",sendConversationMessage:unexpectedDispatch})
    });
    try{
      const root=ctx.env.NEXUS_HOME;
      for(const dir of ["skills","prompts"])fs.mkdirSync(path.join(root,"global",dir),{recursive:true});
      fs.writeFileSync(path.join(root,"global","AGENTS.md"),"# Synthetic fixture\n");
      const origin=await ctx.app.listen({host:"127.0.0.1",port:0});
      const port=new URL(origin).port;
      fs.writeFileSync(path.join(root,".env"),"GATEWAY_AUTH_TOKEN=test-token\nGATEWAY_PORT="+port+"\n",{mode:0o600});
      const auth={authorization:"Bearer test-token"};
      const created=await ctx.app.inject({method:"POST",url:"/api/conversations",headers:auth,payload:{title:"Native CLI fixture"}});
      expect(created.statusCode,created.body).toBe(201);
      const id=created.json().conversationId as string;
      const job=await ctx.app.inject({method:"POST",url:"/api/automation/definitions",headers:auth,payload:{
        name:"Synthetic conditional fixture",enabled:false,trigger:{kind:"schedule",schedule:{kind:"every",everySec:60},deleteAfterRun:false},
        action:{kind:"agent",target:{kind:"conversation",conversationId:id},prompt:"Never dispatch on WAIT"},
        filter:{probe:{kind:"command",command:"printf WAIT",cwd:root,timeoutSec:10},condition:{kind:"stdout_contains",value:"READY"}}
      }});
      expect(job.statusCode,job.body).toBeLessThan(300);
      const jobId=job.json().id as string;
      const detail=await ctx.app.inject({method:"GET",url:"/api/automation/definitions/"+encodeURIComponent(jobId),headers:auth});
      expect(detail.statusCode,detail.body).toBe(200);
      const version=detail.json().revision as string;
      const work=ctx.env.CODEX_WORKSPACE_PATH,script=path.join(work,"verify-native-cli.sh");
      const receipt=path.join(work,"receipt.json"),promptReceipt=path.join(work,"prompt.json"),testReceipt=path.join(work,"trigger.json");
      const denied=path.join(work,"denied.json");
      fs.writeFileSync(script,[
        "#!/bin/sh","set -eu",
        "test \"$("+quote(agent)+" thread current)\" = "+quote(id),
        // Scope denial is observed from the actual child invocation, without
        // sending an administrative mutation to the wrong target.
        "if NEXUS_WORKSPACE_ID=foreign "+quote(agent)+" thread current > /dev/null 2>"+quote(denied)+"; then exit 1; fi",
        "printf '%s' "+quote(JSON.stringify({content:"Synthetic native CLI prompt\n",expectedRevision:null}))+" | "+quote(cli)+" context prompt-save fixture-native --scope user --stdin > "+quote(promptReceipt),
        quote(cli)+" automation test "+quote(jobId)+" --expected-revision "+quote(version)+" > "+quote(testReceipt),
        quote(cli)+" automation run "+quote(jobId)+" --expected-revision "+quote(version)+" > "+quote(receipt),
        "printf '%s\\n' NATIVE_CLI_FIXTURE_DONE"
      ].join("\n")+"\n",{mode:0o700});
      projector=new ConversationEventProjector(ctx.store,"default",work);
      const native=new ClaudeCliClient({
        command:envRaw.CLAUDE_COMMAND||"claude",cwd:work,defaultModel:"haiku",
        env:{...safeChildEnvironment(),CLAUDE_HOME:paths.claudeHome,CLAUDE_CONFIG_DIR:paths.claudeHome,
          NEXUS_HOME:root,NEXUS_CONTEXT_HOME:ctx.env.NEXUS_CONTEXT_HOME,NEXUS_BASE_URL:origin},
        allowedTools:["Bash("+script+")"],permissionMode:"default",
        appendSystemPrompt:"This is an isolated developer verification fixture. Execute only the single explicitly requested local script, once. Do not invoke other tools, inspect private files, access other services, or change permissions.",
        rememberSessionBinding:binding=>ctx.store.upsertBackendSession({workspaceId:binding.workspaceId,conversationId:binding.conversationId,
          backendKind:"claude",backendSessionId:binding.threadId,backendSessionDirectory:binding.directory??null}),
        onStreamEvent:event=>projector?.onBackendEvent({backend:"claude",...event}),
        onLifecycleEvent:event=>projector?.onBackendEvent({backend:"claude",method:event.eventType,payloadJson:event.payloadJson})
      });
      adapter=createClaudeBackendAdapter(native);
      const sent=await ctx.app.inject({method:"POST",url:"/api/conversations/"+encodeURIComponent(id)+"/messages",headers:auth,
        payload:{clientRequestId:"native-cli-fixture",text:"Run exactly this approved local fixture script using Bash, once, without any additional commands or tools: "+script+" . Reply with the result."}});
      expect(sent.statusCode,sent.body).toBe(202);
      const turn=ctx.store.conversations.listTurns("default",id,10)[0];
      expect(turn?.backendSessionId).toBeTruthy();
      try {
        await native.waitUntilThreadIdle({threadId:turn!.backendSessionId,timeoutMs:120000});
      } catch {
        throw new Error("Native Claude execution failed or did not become idle; fixture completion is unverified.");
      }
      expect(fs.existsSync(receipt),"Native Claude finished without the required local fixture receipt").toBe(true);
      await vi.waitFor(()=>{
        expect(ctx.store.conversations.listTurns("default",id,10)[0]?.status).toBe("completed");
      },{timeout:5000,interval:100});
      expect(JSON.parse(fs.readFileSync(denied,"utf8"))).toMatchObject({error:"THREAD_SCOPE_INVALID"});
      expect(JSON.parse(fs.readFileSync(promptReceipt,"utf8"))).toMatchObject({publication:"current",entry:{name:"fixture-native"}});
      expect(fs.readFileSync(path.join(ctx.env.CODEX_HOME,"prompts","fixture-native.md"),"utf8")).toBe("Synthetic native CLI prompt\n");
      expect(JSON.parse(fs.readFileSync(testReceipt,"utf8"))).toEqual({status:"tested",matched:false,exitCode:0});
      const run=JSON.parse(fs.readFileSync(receipt,"utf8"));
      expect(run.status).toBe("queued");
      await vi.waitFor(async()=>{
        const observed=await ctx.app.inject({method:"GET",url:"/api/system/activity/runs/"+run.runId,headers:auth});
        expect(observed.json()).toMatchObject({state:"skipped",reasonCode:"condition_not_matched:stdout_contains"});
      },{timeout:10000});
      expect(ctx.store.listCronRuns({workspaceId:"default",limit:10})).toHaveLength(1);
      expect(unexpectedDispatch).not.toHaveBeenCalled();
    }finally{
      await adapter?.close();
      await ctx.close();
    }
  },210000);
});
