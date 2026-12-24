#!/usr/bin/env node
import { checkAgentBrowser } from "./agent-browser-runtime.mjs";
import { loadNexusDotenv } from "../lib/cli-common.mjs";
import { resolveBrowserScope, verifyBrowserScope, browserSessionIdentity, BrowserError, browserFail } from "./browser-scope.mjs";
import { parseBrowserInvocation, validatePageCommand, validateBrowserBatch } from "./browser-command.mjs";
import { BrowserSession } from "./browser-session.mjs";
import { ProfileError } from "./chrome-profiles.mjs";

export const usage = `Usage:
  nexus browser [--scope NAME] [--anonymous true] open URL
  nexus browser [scope/profile options] snapshot -i
  nexus browser [scope/profile options] --confirm-action true click @e1
  nexus browser [scope/profile options] fill @e1 TEXT
  nexus browser [scope/profile options] get text|value|title|url ...
  nexus browser [scope/profile options] tab list|new|close|keep|TARGET_ID
  nexus browser [scope/profile options] screenshot NAME.png
  nexus browser [scope/profile options] --confirm-action true upload @e1 FILE ...
  nexus browser [scope options] --anonymous true --confirm-action true download @e1 NAME
  nexus browser [scope/profile options] --confirm-action true batch < commands.json
  nexus browser [scope/profile options] status|recover|close
  nexus browser doctor
Options must precede the page command. Batch stdin is an array of argument arrays.
The default uses the shared nexus Chrome profile (macOS); --anonymous true selects an isolated browser.
Legacy --browser-profile ID is accepted only for status/close; nexus is also accepted explicitly.
Manual --scope is only for use outside a Thread. Use exact Target IDs for tab selection.
The confirmation flag is not user authorization.`;

async function main(argv){
  if(!argv.length||(argv.length===1&&["help","-h","--help"].includes(argv[0]))){console.log(usage);return;}
  if(argv.length===1&&argv[0]==="doctor"){
    const agentBrowser=await checkAgentBrowser();
    const success=agentBrowser.status==="available";
    console.log(JSON.stringify({success,agentBrowser,platform:process.platform,
      managedChromeProfiles:process.platform==="darwin"}));
    if(!success)process.exitCode=1;
    return;
  }
  const parsed=parseBrowserInvocation(argv);
  const command=validatePageCommand(parsed.argv,parsed.options);
  let batch;
  if(command.cmd==="batch"){
    if(process.stdin.isTTY)browserFail("BROWSER_INVALID_COMMAND","Pass an array of argument arrays as JSON on stdin.");
    let body="";
    for await(const chunk of process.stdin){body+=chunk;if(Buffer.byteLength(body)>256*1024)browserFail("BROWSER_INVALID_COMMAND","Batch input exceeds its size limit.");}
    try{batch=validateBrowserBatch(JSON.parse(body),parsed.options);}
    catch(e){if(e instanceof BrowserError||e instanceof ProfileError)throw e;browserFail("BROWSER_INVALID_COMMAND","Invalid batch JSON.");}
  }
  const scope=await resolveBrowserScope({manualScope:parsed.options.manualScope});
  const identity=browserSessionIdentity(loadNexusDotenv().nexusHome,scope,parsed.options.profile);
  const result=await new BrowserSession(identity,parsed.options,scope).execute(command,batch,()=>verifyBrowserScope(scope));
  const failed=result.data?.results?.some(step=>step.success===false)??false;
  const body=JSON.stringify({success:!failed,...result});
  if(Buffer.byteLength(body)>512*1024)browserFail("BROWSER_OUTPUT_LIMIT","The result exceeds the output limit; request a smaller observation.");
  console.log(body);if(failed)process.exitCode=1;
}
main(process.argv.slice(2)).catch(e=>{
  const known=e instanceof BrowserError||e instanceof ProfileError;
  console.error(JSON.stringify({success:false,error:{code:known?e.code:"BROWSER_FAILED",message:known?e.message:"Browser operation could not be verified. Inspect status before retrying."}}));
  process.exitCode=1;
});
