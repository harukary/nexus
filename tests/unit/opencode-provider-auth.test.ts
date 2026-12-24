import { describe, expect, it, vi } from "vitest";
import { OpencodeProviderAuth } from "../../src/backends/opencode/provider-auth.js";
const options=[{id:"openai",name:"OpenAI",methods:[{id:"device",type:"oauth",label:"Device code"},{id:"key",type:"key"}]}];
const attempt={attemptID:"attempt-1",url:"https://auth.openai.com/device",instructions:"Enter code",mode:"auto",paste:true,time:{expires:Date.now()+60_000}};
describe("OpenCode v2 OAuth adapter",()=>{
  it("uses integration and method IDs and native OAuth attempt endpoints",async()=>{
    const request=vi.fn(async (path:string,input:{method:string;json?:unknown})=>{
      if(path==="/integration")return options;
      if(path.endsWith("/complete")||input.method==="DELETE")return true;
      if(path.endsWith("attempt-1"))return {status:"complete"};
      return attempt;
    });
    const oauth=new OpencodeProviderAuth(request);
    expect(await oauth.list()).toEqual([
      {integrationId:"openai",methodId:"device",type:"oauth",label:"Device code",integrationName:"OpenAI"},
      {integrationId:"openai",methodId:"key",type:"key",label:"API key",integrationName:"OpenAI"}
    ]);
    expect(await oauth.start({integrationId:"openai",methodId:"device"})).toEqual(attempt);
    expect(request).toHaveBeenCalledWith("/integration/openai/connect/oauth",{method:"POST",json:{methodID:"device"}});
    expect(await oauth.status("openai","attempt-1")).toBe("complete");
    await oauth.submit("openai","attempt-1","test-code");
    expect(request).toHaveBeenCalledWith("/integration/openai/connect/oauth/attempt-1/complete",{method:"POST",json:{code:"test-code"}});
    await oauth.cancel("openai","attempt-1");
    expect(request).toHaveBeenCalledWith("/integration/openai/connect/oauth/attempt-1",{method:"DELETE"});
  });
  it("lists native key methods without IDs, excludes unsupported forms and connects with only the key",async()=>{
    const request=vi.fn(async (path:string)=>path==="/integration"?[
      {id:"opencode",name:"OpenCode",methods:[{type:"key",label:"API key (service account)"},{type:"env"},{type:"oauth",id:"device"}]},
      {id:"opencode-go",name:"OpenCode Go",methods:[{type:"key"},{type:"env"}]},
      {id:"form",methods:[{type:"key",form:[{id:"extra"}]}]}
    ]:true);
    const auth=new OpencodeProviderAuth(request);
    const options=await auth.list();
    expect(options).toHaveLength(3);
    expect(options).toContainEqual({integrationId:"opencode-go",integrationName:"OpenCode Go",methodId:"key",type:"key",label:"API key"});
    await auth.connectKey({integrationId:"opencode",methodId:"key"},"fixture-key");
    expect(request).toHaveBeenLastCalledWith("/integration/opencode/connect/key",{method:"POST",json:{key:"fixture-key"}});
    await expect(auth.connectKey({integrationId:"opencode",methodId:"device"},"fixture-key")).rejects.toThrow("opencode_key_method_unavailable");
    await expect(auth.start({integrationId:"opencode",methodId:"key"})).rejects.toThrow("opencode_oauth_method_unavailable");
  });
  it("coalesces concurrent readers and retries a transient empty catalog",async()=>{
    const request=vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(options);
    const auth=new OpencodeProviderAuth(request);
    const a=auth.list(),b=auth.list();
    expect(a).toBe(b);
    const result=await a;
    expect(result).toHaveLength(2);
    expect(await b).toEqual(result);
    expect(request).toHaveBeenCalledTimes(2);
    // A later read is fresh, not an indefinitely cached credential catalog.
    request.mockResolvedValueOnce([{id:"other",methods:[{type:"key"}]}]);
    expect(await auth.list()).toMatchObject([{integrationId:"other"}]);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("does not report persistent empty catalogs as successful or poison later reads",async()=>{
    const request=vi.fn().mockResolvedValue([]);
    const auth=new OpencodeProviderAuth(request);
    await expect(auth.list()).rejects.toThrow("opencode_login_options_unavailable");
    expect(request).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce(options);
    expect(await auth.list()).toHaveLength(2);
  });
  it("does not expose a native error containing credential material",async()=>{
    const request=vi.fn(async(path:string)=>{
      if(path==="/integration")return [{id:"opencode",methods:[{type:"key"}]}];
      throw new Error("native error fixture-secret");
    });
    const auth=new OpencodeProviderAuth(request);
    await expect(auth.connectKey({integrationId:"opencode",methodId:"key"},"fixture-secret")).rejects.toThrow(/^opencode_key_connection_failed$/);
  });
  it("rejects fabricated methods and non-HTTPS authorization URLs",async()=>{
    const request=vi.fn(async (path:string)=>path==="/integration"?options:{...attempt,url:"http://example.org"});
    const oauth=new OpencodeProviderAuth(request);
    await expect(oauth.start({integrationId:"openai",methodId:"not-listed"})).rejects.toThrow("opencode_oauth_method_unavailable");
    expect(request).toHaveBeenCalledTimes(1);
    await expect(oauth.start({integrationId:"openai",methodId:"device"})).rejects.toThrow("opencode_oauth_url_invalid");
  });
});
