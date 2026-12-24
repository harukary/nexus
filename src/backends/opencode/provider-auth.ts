import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";

const optionSchema=z.object({
  id:z.string(), name:z.string().optional(),
  methods:z.array(z.object({type:z.string(),id:z.string().optional(),label:z.string().optional(),form:z.unknown().optional()}).passthrough()).default([])
}).passthrough();
const attemptSchema=z.object({attemptID:z.string().min(1),url:z.string().url(),instructions:z.string(),mode:z.enum(["auto","code"]),paste:z.boolean().optional(),time:z.object({expires:z.number().finite()})});
const statusSchema=z.object({status:z.enum(["pending","complete","failed","expired"])});
export type OpencodeLoginOption={integrationId:string;methodId:string;type:"oauth"|"key";label:string;integrationName:string};
export type OpencodeOauthAttempt=z.infer<typeof attemptSchema>;
type Request=(path:string,input:{method:string;json?:unknown})=>Promise<unknown>;

/** OpenCode's v2 integration API owns attempt state, expiration and credential persistence. */
export class OpencodeProviderAuth {
  private catalogRequest:Promise<OpencodeLoginOption[]>|undefined;
  constructor(private readonly request:Request){}
  list():Promise<OpencodeLoginOption[]>{
    // Concurrent readers share one native initialization, but never cache a
    // transient empty result or retain an old set of authorization methods.
    return this.catalogRequest??=(async()=>{
      try{
        for(let attempt=0;attempt<3;attempt++){
          const options=await this.readOptions();
          if(options.length)return options;
          if(attempt<2)await delay(250*(attempt+1));
        }
        throw new Error("opencode_login_options_unavailable");
      }finally{this.catalogRequest=undefined;}
    })();
  }
  private async readOptions():Promise<OpencodeLoginOption[]>{
    const integrations=z.array(optionSchema).parse(await this.request("/integration",{method:"GET"}));
    return integrations.flatMap(integration=>{
      const options:OpencodeLoginOption[]=[];
      for(const method of integration.methods){
        // Native key methods have no ID. The connect/key endpoint takes a
        // single key; never offer a provider-specific multi-field form here.
        const type=method.type;
        if(type!=="oauth"&&type!=="key")continue;
        const methodId=type==="key"?"key":method.id;
        if(!methodId||(type==="key"&&method.form!=null&&(!Array.isArray(method.form)||method.form.length>0)))continue;
        const option:OpencodeLoginOption={integrationId:integration.id,methodId,type,label:method.label??(type==="key"?"API key":methodId),integrationName:integration.name??integration.id};
        if(!options.some(o=>o.type===type&&o.methodId===methodId))options.push(option);
      }
      return options;
    });
  }
  async connectKey(selection:{integrationId:string;methodId:string},key:string):Promise<void>{
    const options=await this.list();
    if(!options.some(o=>o.type==="key"&&o.integrationId===selection.integrationId&&o.methodId===selection.methodId))throw new Error("opencode_key_method_unavailable");
    // Do not expose native response bodies: they may contain submitted data.
    try{
      const result=await this.request("/integration/"+encodeURIComponent(selection.integrationId)+"/connect/key",{method:"POST",json:{key}});
      if(result!==true)throw new Error("unexpected native response");
    }catch{throw new Error("opencode_key_connection_failed");}
  }
  private path(integrationId:string,attemptId?:string):string{
    return "/integration/"+encodeURIComponent(integrationId)+"/connect/oauth"+(attemptId?"/"+encodeURIComponent(attemptId):"");
  }
  async start(selection:{integrationId:string;methodId:string}):Promise<OpencodeOauthAttempt>{
    const options=await this.list();
    if(!options.some(o=>o.type==="oauth"&&o.integrationId===selection.integrationId&&o.methodId===selection.methodId))throw new Error("opencode_oauth_method_unavailable");
    const attempt=attemptSchema.parse(await this.request(this.path(selection.integrationId),{method:"POST",json:{methodID:selection.methodId}}));
    const url=new URL(attempt.url);
    if(url.protocol!=="https:"){
      await this.cancel(selection.integrationId,attempt.attemptID).catch(()=>undefined);
      throw new Error("opencode_oauth_url_invalid");
    }
    return attempt;
  }
  async status(integrationId:string,attemptId:string):Promise<"pending"|"complete"|"failed"|"expired">{
    return statusSchema.parse(await this.request(this.path(integrationId,attemptId),{method:"GET"})).status;
  }
  async submit(integrationId:string,attemptId:string,code:string):Promise<void>{
    await this.request(this.path(integrationId,attemptId)+"/complete",{method:"POST",json:{code}});
  }
  async cancel(integrationId:string,attemptId:string):Promise<void>{
    await this.request(this.path(integrationId,attemptId),{method:"DELETE"});
  }
}
