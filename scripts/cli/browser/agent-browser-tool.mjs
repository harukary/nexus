#!/usr/bin/env node
import { checkAgentBrowser } from "./agent-browser-runtime.mjs";
import { loadNexusDotenv } from "../lib/cli-common.mjs";
import { resolveBrowserScope, verifyBrowserScope, browserSessionIdentity, BrowserError, browserFail } from "./browser-scope.mjs";
import { parseBrowserInvocation, validatePageCommand, validateBrowserBatch } from "./browser-command.mjs";
import { BrowserSession } from "./browser-session.mjs";
import { ProfileError } from "./chrome-profiles.mjs";

export const usage = `Usage: nexus browser [options] COMMAND
Options (before the command):
  --anonymous true          isolated browser (use on every command from the first open)
  --scope NAME              manual scope, only outside a Thread
  --confirm-action true     required for actions marked [C] or [E]
  --unsafe true             required for eval
  --allowed-domains LIST    anonymous only, set before the first open
  --allow-sensitive-file true
Page:
  open URL | back | forward | reload
  snapshot [-i] [-c] [-u] [-d N] [-s SELECTOR] [--delta] [--full]
  get title|url
  get text|value|count|box|styles SELECTOR
  get attr SELECTOR NAME    standard attributes, aria-*, data-* (not value or secret-like names)
  get html SELECTOR         anonymous only
  is visible|enabled|checked SELECTOR
  wait SELECTOR|MS(<=60000) | wait SELECTOR --state STATE | wait --text|--url|--load VALUE
  console|errors [--clear]  anonymous only
Actions ([C] needs confirmation on the shared profile; not with --anonymous true):
  hover|focus|scrollintoview|highlight SELECTOR
  fill|type SELECTOR TEXT
  scroll up|down|left|right [PIXELS] [--selector SELECTOR]
  click|dblclick|check|uncheck SELECTOR [C]
  drag SOURCE TARGET [C]
  select SELECTOR VALUE... [--by value|label] [C]
  press|keydown|keyup KEY (for example Control+a) [C]
  keyboard type|inserttext TEXT [C]
  mouse move X Y | wheel DY [DX] | down|up [left|right|middle] [C for down/up]
  find role|text|label|placeholder|alt|title|testid|first|last VALUE click|fill|check|hover|text [TEXT]
  find nth N SELECTOR ACTION [TEXT]; role accepts --name NAME; --exact [C for click/fill/check]
Emulation:
  set viewport WIDTH(100-7680) HEIGHT(100-4320) [SCALE(0.5-4)]
  set device NAME | set media dark|light [reduced-motion] | set offline on|off | set geo LAT LNG
Files and JavaScript ([E] always needs confirmation):
  screenshot [--full] [--annotate] [--selector SELECTOR] NAME.png|NAME.jpg [--quality 0-100 for jpg]
  pdf NAME.pdf
  upload SELECTOR FILE... [E]
  download SELECTOR NAME [E] (anonymous only)
  eval JS [E] (also needs --unsafe true)
Session:
  tab list|new [URL]|close [ID]|keep live|throttled [ID]|TARGET_ID
  batch < commands.json     array of argument arrays; no tab, file, eval or get value steps
  status | recover | close
  nexus browser doctor
The default uses the shared nexus Chrome profile (macOS); --anonymous true selects an isolated browser.
Legacy --browser-profile ID is accepted only for status/close; nexus is also accepted explicitly.
Use exact Target IDs for tab selection. The confirmation flag is not user authorization.`;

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
