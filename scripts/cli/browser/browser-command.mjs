import { browserFail } from "./browser-scope.mjs";
import { DEFAULT_PROFILE_ID, validateProfileId } from "./chrome-profiles.mjs";

const bad = () => browserFail("BROWSER_INVALID_COMMAND", "Unsupported command or arguments. Use nexus browser help.");
const targetId = /^[0-9a-f]{32}$/i;
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const validSelector = value => typeof value === "string" && value.length > 0 && value.length <= 2048 && !value.startsWith("-") && !value.includes("\0");
const confirm = options => {
  if (!options.confirm) browserFail("ACTION_CONFIRMATION_REQUIRED", "Verify the exact target and authorization before using --confirm-action true.");
};
function validateUrl(value) {
  if (value === "about:blank") return;
  let url;
  try { url = new URL(value); } catch { bad(); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || value.length > 32_768 || /[\x00-\x20]/.test(value)) bad();
}
function domainList(value) {
  const domains = value.split(",");
  if (domains.length > 32 || domains.some(d => !/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(d))) bad();
  return [...new Set(domains.map(d=>d.toLowerCase()))].sort().join(",");
}
export function parseBrowserInvocation(argv) {
  const options = {profile:DEFAULT_PROFILE_ID,manualScope:undefined,confirm:false,unsafe:false,allowSensitive:false,domains:undefined};
  const keys = new Set();
  let i=0;
  while (argv[i]?.startsWith("--")) {
    const flag=argv[i++];
    if (keys.has(flag)) bad();
    keys.add(flag);
    const value=argv[i++];
    if (typeof value !== "string" || !value || value.startsWith("--")) bad();
    switch (flag) {
      case "--browser-profile": options.profile=validateProfileId(value); break;
      case "--anonymous": if(value!=="true")bad(); options.profile=null; break;
      case "--scope": options.manualScope=value; break;
      case "--confirm-action": if(value!=="true")bad(); options.confirm=true; break;
      case "--unsafe": if(value!=="true")bad(); options.unsafe=true; break;
      case "--allow-sensitive-file": if(value!=="true")bad(); options.allowSensitive=true; break;
      case "--allowed-domains": options.domains=domainList(value); break;
      default: bad();
    }
  }
  if (keys.has("--anonymous") && keys.has("--browser-profile")) bad();
  if (options.profile && options.profile !== DEFAULT_PROFILE_ID && !["status", "close"].includes(argv[i]))
    browserFail("BROWSER_PROFILE_RETIRED", "Use the nexus profile. Legacy profiles only support status and close for cleanup.");
  if (options.profile && options.domains) browserFail("BROWSER_DOMAIN_POLICY_UNSUPPORTED", "Domain restrictions cannot be enforced on an attached shared Chrome profile.");
  return {options, argv:argv.slice(i)};
}

/** A closed command vocabulary prevents launch, auth export, arbitrary CDP,
 * session switches, plugins, alternate flags and nested batch escape routes.
 * Operands are forwarded unchanged, including signed URLs and literal input. */
export function validatePageCommand(argv, options, {batch=false}={}) {
  if (!Array.isArray(argv) || !argv.length || argv.length>64 || argv.some(x=>typeof x!=="string"||x.includes("\0")||x.length>65_536)) bad();
  const [cmd,...args]=argv;
  const result={cmd,argv:[...argv]};
  const exact = count => { if(args.length!==count)bad(); };
  const selector = value => { if(!validSelector(value))bad(); };
  const plain = value => { if(!value||value.startsWith("-"))bad(); };
  switch(cmd) {
    case "status": case "close": case "recover":
      exact(0); if(batch)bad(); return result;
    case "open":
      exact(1); validateUrl(args[0]); return result;
    case "back": case "forward": case "reload":
      exact(0); return result;
    case "snapshot": {
      const used=new Set();
      for(let i=0;i<args.length;i++) {
        const aliases={"-i":"interactive","--interactive":"interactive","-c":"compact","--compact":"compact","-d":"depth","--depth":"depth","-s":"selector","--selector":"selector","-u":"urls","--urls":"urls"};
        const key=Object.hasOwn(aliases,args[i])?aliases[args[i]]:null;
        if(!key||used.has(key))bad();
        used.add(key);
        if(key==="depth"&&!/^(?:[1-9]|[1-3][0-9]|40)$/.test(args[++i]??""))bad();
        if(key==="selector")selector(args[++i]);
      }
      return result;
    }
    case "get": {
      const [kind,sel,attr]=args;
      if(["title","url"].includes(kind)){exact(1);return result;}
      if(["text","count","box"].includes(kind)){exact(2);selector(sel);return result;}
      if(kind==="value"){exact(2);selector(sel);if(batch)bad();return result;}
      if(kind==="attr"){exact(3);selector(sel);if(!["href","type","role","aria-label","aria-checked","aria-expanded","disabled","name","autocomplete"].includes(attr))bad();return result;}
      bad(); break;
    }
    case "is":
      exact(2); if(!["visible","enabled","checked"].includes(args[0]))bad();selector(args[1]);return result;
    case "click": case "dblclick":
      exact(1);selector(args[0]);confirm(options);return result;
    case "hover": case "focus": case "scrollintoview":
      exact(1);selector(args[0]);return result;
    case "fill": case "type": {
      if(args.length===3&&args[1]==="--") { selector(args[0]); }
      else {exact(2);selector(args[0]);if(args[1].startsWith("-"))bad();}
      result.argv=[cmd,args[0],"--",args.at(-1)];return result;
    }
    case "press":
      exact(1);plain(args[0]);confirm(options);return result;
    case "check": case "uncheck":
      exact(1);selector(args[0]);confirm(options);return result;
    case "select":
      if(args.length<2||args.length>12)bad();selector(args[0]);for(const arg of args.slice(1))plain(arg);confirm(options);return result;
    case "scroll":
      if(args.length<1||args.length>2||!["up","down","left","right"].includes(args[0])||(args[1]!==undefined&&!/^[1-9]\d{0,4}$/.test(args[1])))bad();return result;
    case "wait":
      if(args.length===1) {
        if(/^\d+$/.test(args[0])){if(Number(args[0])>30_000)bad();}else selector(args[0]);
      }else if(args.length===2&&args[0]==="--text"){if(!args[1]||args[1].startsWith("--"))bad();}
      else if(args.length===2&&args[0]==="--url"){if(!args[1]||args[1].startsWith("--"))bad();}
      else if(args.length===2&&args[0]==="--load"){if(!["load","domcontentloaded","networkidle"].includes(args[1]))bad();}
      else if(args.length===3&&args[1]==="--state"){selector(args[0]);if(!["visible","hidden","attached","detached"].includes(args[2]))bad();}
      else bad();
      return result;
    case "eval":
      exact(1);if(batch||args[0].startsWith("-"))bad();
      if(!options.unsafe)browserFail("BROWSER_UNSAFE_REQUIRED","Arbitrary JavaScript requires --unsafe true and explicit authorization.");
      confirm(options);return result;
    case "tab": {
      if(batch)bad();
      const [op,value,id]=args;
      if(args.length===0||op==="list"){if(args.length>1)bad();return {...result,argv:["tab","list"]};}
      if(op==="new"){if(args.length>2)bad();if(value!==undefined)validateUrl(value);return result;}
      if(op==="close"){if(args.length>2||(value!==undefined&&!targetId.test(value)))bad();return result;}
      if(op==="keep"){if(args.length<2||args.length>3||!["live","throttled"].includes(value)||(id!==undefined&&!targetId.test(id)))bad();return result;}
      if(args.length!==1||!targetId.test(op))bad();
      return result;
    }
    case "upload":
      if(batch||args.length<2||args.length>9)bad();
      selector(args[0]);for(const file of args.slice(1))plain(file);confirm(options);return result;
    case "download":
      exact(2);if(batch||!safeName.test(args[1]))bad();selector(args[0]);confirm(options);
      if(options.profile)browserFail("BROWSER_DOWNLOAD_UNSUPPORTED","agent-browser cannot verify a saved download through shared CDP. Use --anonymous true from the initial open.");
      return result;
    case "screenshot":
      exact(1);if(batch||!safeName.test(args[0])||!args[0].toLowerCase().endsWith(".png"))bad();return result;
    case "batch":
      exact(0);if(batch)bad();return result;
    default: bad();
  }
}

export function validateBrowserBatch(value, options) {
  if(!Array.isArray(value)||value.length===0||value.length>32)bad();
  return value.map(step=>validatePageCommand(step,options,{batch:true}));
}

const privateKeys = /^(?:lifecycle|websocketdebuggerurl|cdpurl|password|token|secret|authorization|cookie|cookies)$/i;
export function sanitizeBrowserResult(value, inputs=[]) {
  const exact=inputs.filter(v=>typeof v==="string"&&v.length>0);
  function cleanString(text) {
    for(const raw of exact)text=text.split(raw).join("[redacted]");
    return text.replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, raw=>{
      try{const u=new URL(raw);u.username="";u.password="";u.search="";u.hash="";return u.toString();}
      catch{return "[redacted-url]";}
    }).slice(0,20_000);
  }
  function clean(item,depth) {
    if(depth>10)return "[truncated]";
    if(typeof item==="string")return cleanString(item);
    if(Array.isArray(item))return item.slice(0,200).map(v=>clean(v,depth+1));
    if(item&&typeof item==="object")return Object.fromEntries(Object.entries(item).filter(([key])=>!privateKeys.test(key)).slice(0,200).map(([k,v])=>[cleanString(k),clean(v,depth+1)]));
    return item;
  }
  return clean(value,0);
}

/** Don't echo submitted input (upstream type/fill and batch output may do so). */
export function safePageData(command,data) {
  if(command.cmd==="fill"||command.cmd==="type")return {applied:true};
  return sanitizeBrowserResult(data);
}
