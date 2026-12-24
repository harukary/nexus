import {describe,expect,it} from "vitest";
import {parseBrowserInvocation,validatePageCommand,validateBrowserBatch,safePageData,sanitizeBrowserResult} from "../../scripts/cli/browser/browser-command.mjs";
const defaults=parseBrowserInvocation([]).options;
const approved={...defaults,confirm:true,unsafe:true};
describe("agent-browser command boundary",()=>{
  it("defaults to nexus and keeps manual scope independent of upstream options",()=>{
    const {options,argv}=parseBrowserInvocation(["--scope","work","open","https://example.com"]);
    expect(options).toMatchObject({profile:"nexus",manualScope:"work"});
    expect(argv).toEqual(["open","https://example.com"]);
    expect(parseBrowserInvocation(["--anonymous","true","status"]).options.profile).toBeNull();
    expect(parseBrowserInvocation(["--browser-profile","nexus","status"]).options.profile).toBe("nexus");
    expect(parseBrowserInvocation(["--browser-profile","legacy","close"]).options.profile).toBe("legacy");
    expect(()=>parseBrowserInvocation(["--browser-profile","legacy","open","https://example.com"])).toThrow(expect.objectContaining({code:"BROWSER_PROFILE_RETIRED"}));
    expect(()=>parseBrowserInvocation(["--browser-profile","nexus","--anonymous","true","status"])).toThrow();
    for(const flag of ["--session","--namespace","--cdp","--profile","--config","--auto-connect","--restore","--engine","--proxy","--args","--state","--no-pin-tab"]){
      expect(()=>parseBrowserInvocation([flag,"x","open","https://example.com"])).toThrow();
    }
    expect(()=>parseBrowserInvocation(["--scope","a","--scope","b","status"])).toThrow();
  });
  it("rejects domain restriction on shared CDP rather than silently dropping it",()=>{
    expect(()=>parseBrowserInvocation(["--allowed-domains","example.com","open","https://example.com"])).toThrow(expect.objectContaining({code:"BROWSER_DOMAIN_POLICY_UNSUPPORTED"}));
    expect(parseBrowserInvocation(["--anonymous","true","--allowed-domains","b.example.com,example.com,b.example.com","open","https://example.com"]).options.domains).toBe("b.example.com,example.com");
    expect(()=>parseBrowserInvocation(["--anonymous","true","--allowed-domains","https://example.com","open","https://example.com"])).toThrow();
  });
  it("keeps signed navigation and literal input intact",()=>{
    const url="https://example.com/link?signature=a%2Bb&next=%2Fpath#view";
    expect(validatePageCommand(["open",url],defaults).argv).toEqual(["open",url]);
    expect(validatePageCommand(["fill","@e1","--","--state secret.json"],defaults).argv).toEqual(["fill","@e1","--","--state secret.json"]);
    for(const url of ["file:///etc/passwd","javascript:alert(1)","data:text/html,hello","https://a:b@example.com"]){
      expect(()=>validatePageCommand(["open",url],defaults)).toThrow();
    }
  });
  it("requires explicit confirmation for clicks and key actions and separately gates eval",()=>{
    for(const args of [["click","@e1"],["press","Enter"],["select","@e1","a"],["check","@e1"]]){
      expect(()=>validatePageCommand(args,defaults)).toThrow(expect.objectContaining({code:"ACTION_CONFIRMATION_REQUIRED"}));
      expect(validatePageCommand(args,approved).argv).toEqual(args);
    }
    expect(()=>validatePageCommand(["eval","1+1"],{...defaults,confirm:true})).toThrow(expect.objectContaining({code:"BROWSER_UNSAFE_REQUIRED"}));
    expect(validatePageCommand(["eval","1+1"],approved).cmd).toBe("eval");
  });
  it("rejects alternative command and flag escape routes, raw auth exports, foreign-index operations",()=>{
    for(const args of [["connect","9222"],["get","cdp-url"],["get","html","body"],["get","attr","@e1","value"],["cookies","get"],["storage","local"],["state","save"],["auth","list"],["close","--all"],["open","https://example.com","--profile","x"],["click","@e1","--new-tab"],["tab","1"],["tab","close","t2"],["tab","keep","live","t1"],["screenshot","../x.png"],["wait","--fn","document.cookie"],["snapshot","-i","--session","other"]]){
      expect(()=>validatePageCommand(args,approved),args.join(" ")).toThrow();
    }
  });
  it("validates all upstream batch items before any operation",()=>{
    expect(validateBrowserBatch([["snapshot","-i"],["click","@e1"],["fill","@e2","literal"]],approved)).toHaveLength(3);
    for(const step of [["batch"],["tab","new"],["close"],["get","value","@e1"],["eval","1"],["screenshot","x.png"],["click","@e1","--cdp","1234"]]){
      expect(()=>validateBrowserBatch([["snapshot"],step],approved)).toThrow();
    }
    expect(()=>validateBrowserBatch([["snapshot"],["press","Enter"]],defaults)).toThrow(expect.objectContaining({code:"ACTION_CONFIRMATION_REQUIRED"}));
  });
  it("gates uploads and downloads, rejects unsafe filenames and shared-CDP downloads",()=>{
    expect(validatePageCommand(["upload","@e1","./one.png","./two.png"],approved).cmd).toBe("upload");
    expect(()=>validatePageCommand(["upload","@e1","./one.png"],defaults)).toThrow(expect.objectContaining({code:"ACTION_CONFIRMATION_REQUIRED"}));
    expect(()=>validatePageCommand(["upload","@e1","--config"],approved)).toThrow();
    expect(()=>validatePageCommand(["download","@e1","../file"],{...approved,profile:null})).toThrow();
    expect(validatePageCommand(["download","@e1","file.txt"],{...approved,profile:null}).cmd).toBe("download");
    expect(()=>validatePageCommand(["download","@e1","file.txt"],approved)).toThrow(expect.objectContaining({code:"BROWSER_DOWNLOAD_UNSUPPORTED"}));
    expect(()=>validateBrowserBatch([["upload","@e1","./file"]],approved)).toThrow();
    expect(validatePageCommand(["recover"],defaults).cmd).toBe("recover");
  });
  it("does not echo typed data, launch metadata or signed URL query",()=>{
    expect(safePageData({cmd:"fill",argv:["fill","@e1","fixture"]},{value:"fixture",lifecycle:{}})).toEqual({applied:true});
    const cleaned=sanitizeBrowserResult({url:"https://example.com/a?sig=secret#fragment",error:"see https://example.com/b?token=secret",lifecycle:{port:9999},token:"secret"});
    expect(cleaned).toEqual({url:"https://example.com/a",error:"see https://example.com/b"});
  });
});
