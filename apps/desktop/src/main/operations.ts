import { NexusApiError, isDefiniteSubmissionRejection, sendReceiptDisposition, type NexusApiClient } from "@nexus/client/client";
import type { BackendKind, ContextLocation, ConversationInput, FileMutation, FileSource, PromptScope, TimelineCursor } from "@nexus/client/types";
import {confirmForkReceipt} from "@nexus/client/threadActions";
import {isProjectIconPath, PROJECT_ICON_MAX_BYTES} from "@nexus/client/projectIcon";
import { randomUUID } from "node:crypto";
import { PROJECT_CREATION_SLOT, SCHEDULE_CREATION_SLOT, type ApiMethods, type ContextScope, type ForkRequest, type PendingOperation, type WorkspaceScope } from "../shared/bridge";
import type { DecisionFilter, DecisionPreset, DecisionProfileUpdate, ScheduledTaskSchedule, ScheduledTaskCondition, ScheduledTaskSettings } from "@nexus/client/types";
import type { SkillUsageAnalyticsQuery, ThreadUsageAnalyticsQuery, UsageAnalyticsQuery, UsageAnalyticsRange, UsageAnalyticsThreadSort } from "@nexus/client/usageAnalytics";
import type { SendReceipts } from "./send-receipts";

const text = (value: unknown, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid request argument.");
  return value;
};
const number = (value: unknown, max = Number.MAX_SAFE_INTEGER): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error("Invalid request number.");
  return value;
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid request object.");
  return value as Record<string, unknown>;
};
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some(k => !allowed.includes(k))) throw new Error("Unexpected request argument.");
}
function timelineCursor(raw: unknown): TimelineCursor {
  const value = object(raw);
  keys(value, ["limit", "before", "after", "around", "from", "through"]);
  const result: TimelineCursor = {};
  for (const key of ["limit", "before", "after", "around", "from", "through"] as const) {
    if (value[key] !== undefined) result[key] = number(value[key], key === "limit" ? 20 : Number.MAX_SAFE_INTEGER);
  }
  return result;
}
function pathText(value: unknown, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > 4096 || (!allowEmpty && !value.trim()) || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid path.");
  return value;
}
function relativePath(value: unknown): string {
  const path = pathText(value, true);
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) throw new Error("Invalid relative path.");
  return path;
}
function backend(raw: unknown): BackendKind {
  if (raw !== "codex" && raw !== "claude" && raw !== "antigravity" && raw !== "opencode") throw new Error("Invalid provider.");
  return raw;
}
function usageAnalyticsRange(raw: unknown): UsageAnalyticsRange {
  if (raw !== "24h" && raw !== "7d" && raw !== "30d" && raw !== "all") throw new Error("Invalid usage analytics range.");
  return raw;
}
function usageAnalyticsSort(raw: unknown): UsageAnalyticsThreadSort {
  if (raw !== "cost" && raw !== "weighted" && raw !== "cache_write" && raw !== "cache_read" && raw !== "context_load" && raw !== "turns" && raw !== "recent") {
    throw new Error("Invalid usage analytics sort.");
  }
  return raw;
}
function usageAnalyticsQuery(raw: unknown): UsageAnalyticsQuery | undefined {
  if (raw === undefined) return undefined;
  const value = object(raw);
  keys(value, ["range", "from", "to", "backend", "projectId", "botId", "origin"]);
  return {
    ...(value.range !== undefined ? { range: usageAnalyticsRange(value.range) } : {}),
    ...(value.from !== undefined ? { from: text(value.from, 64) } : {}),
    ...(value.to !== undefined ? { to: text(value.to, 64) } : {}),
    ...(value.backend !== undefined ? { backend: backend(value.backend) } : {}),
    ...(value.projectId !== undefined ? { projectId: text(value.projectId, 128) } : {}),
    ...(value.botId !== undefined ? { botId: text(value.botId, 128) } : {}),
    ...(value.origin !== undefined ? { origin: text(value.origin, 128) } : {})
  };
}
function threadUsageAnalyticsQuery(raw: unknown): ThreadUsageAnalyticsQuery | undefined {
  if (raw === undefined) return undefined;
  const value = object(raw);
  keys(value, ["range", "from", "to", "backend", "projectId", "botId", "origin", "sort", "limit"]);
  const limit = value.limit === undefined ? undefined : number(value.limit, 200);
  if (limit !== undefined && limit < 1) throw new Error("Invalid usage analytics limit.");
  return {
    ...(value.range !== undefined ? { range: usageAnalyticsRange(value.range) } : {}),
    ...(value.from !== undefined ? { from: text(value.from, 64) } : {}),
    ...(value.to !== undefined ? { to: text(value.to, 64) } : {}),
    ...(value.backend !== undefined ? { backend: backend(value.backend) } : {}),
    ...(value.projectId !== undefined ? { projectId: text(value.projectId, 128) } : {}),
    ...(value.botId !== undefined ? { botId: text(value.botId, 128) } : {}),
    ...(value.origin !== undefined ? { origin: text(value.origin, 128) } : {}),
    ...(value.sort !== undefined ? { sort: usageAnalyticsSort(value.sort) } : {}),
    ...(limit !== undefined ? { limit } : {})
  };
}

function skillUsageAnalyticsQuery(raw: unknown): SkillUsageAnalyticsQuery | undefined {
  if (raw === undefined) return undefined;
  const value = object(raw);
  keys(value, ["range", "backend", "projectId"]);
  return {
    ...(value.projectId !== undefined ? { projectId: text(value.projectId, 128) } : {}),
    ...(value.range !== undefined ? { range: usageAnalyticsRange(value.range) } : {}),
    ...(value.backend !== undefined ? { backend: backend(value.backend) } : {})
  };
}

async function threadSource(client:NexusApiClient, threadId:string, rootId:string):Promise<FileSource> {
  const snapshot=await client.getSnapshot(text(threadId));
  const target=snapshot.workTarget;
  if (!target || !target.workingDirectory || target.rootId!==text(rootId)) throw new Error("Thread work target changed.");
  return target.projectId
    ? {kind:"project",projectId:target.projectId,rootId}
    : {kind:"thread",conversationId:threadId,rootId};
}
async function gitProject(client:NexusApiClient,threadId:string,rootId:string) {
  const source=await threadSource(client,threadId,rootId);
  if(source.kind!=="project")throw new Error("Git comparison requires a project.");
  return source.projectId;
}

function revision(value:unknown):string {
  const result=text(value,64);
  if(!/^[a-f0-9]{64}$/.test(result))throw new Error("Invalid revision.");
  return result;
}
function externalSkillSource(raw:unknown):import("@nexus/client/types").ExternalSkillSource{
  const value=object(raw);
  keys(value,["kind","location","directory"]);
  if(value.kind!=="git"&&value.kind!=="local")throw new Error("Invalid Skill source.");
  return {kind:value.kind,location:text(value.location,2048),directory:relativePath(value.directory)};
}
function operationId(value:unknown):string{
  const result=text(value,100);
  if(!/^[A-Za-z0-9_-]{20,100}$/.test(result))throw new Error("Invalid operation ID.");
  return result;
}
function projectFolder(value:unknown):string{
  const name=text(value,255);
  if(name!==name.trim()||Buffer.byteLength(name)>255||name==="."||name===".."||/[\\/\x00-\x1f\x7f]/.test(name))throw new Error("Invalid folder name.");
  return name;
}
function scheduleBody(value:unknown):ScheduledTaskSchedule{
  const raw=object(value);
  const zone=()=>{const timeZone=text(raw.timeZone,128);new Intl.DateTimeFormat("en-US",{timeZone});return timeZone;};
  switch(raw.kind){
    case "at":keys(raw,["kind","atMs"]);return {kind:"at",atMs:number(raw.atMs)};
    case "every":keys(raw,["kind","everySec"]);if(number(raw.everySec)<60)throw new Error("Invalid interval.");return {kind:"every",everySec:raw.everySec as number};
    case "hourly":keys(raw,["kind","minute","timeZone"]);return {kind:"hourly",minute:number(raw.minute,59),timeZone:zone()};
    case "daily":keys(raw,["kind","hour","minute","timeZone"]);return {kind:"daily",hour:number(raw.hour,23),minute:number(raw.minute,59),timeZone:zone()};
    case "weekly":keys(raw,["kind","weekday","hour","minute","timeZone"]);return {kind:"weekly",weekday:number(raw.weekday,6),hour:number(raw.hour,23),minute:number(raw.minute,59),timeZone:zone()};
    case "interval":{
      keys(raw,["kind","everySec","hour","minute","timeZone"]);
      const everySec=number(raw.everySec,86400);
      if(everySec<3600||everySec%3600||86400%everySec)throw new Error("Invalid aligned interval.");
      return {kind:"interval",everySec,hour:number(raw.hour,23),minute:number(raw.minute,59),timeZone:zone()};
    }
    default:throw new Error("Invalid schedule.");
  }
}
function taskSettings(raw:Record<string,unknown>):ScheduledTaskSettings{
  if(typeof raw.enabled!=="boolean"||typeof raw.deleteAfterRun!=="boolean")throw new Error("Invalid task settings.");
  return {name:text(raw.name,200),message:text(raw.message,200_000),enabled:raw.enabled,deleteAfterRun:raw.deleteAfterRun,schedule:scheduleBody(raw.schedule)};
}
function conditionBody(value:unknown):ScheduledTaskCondition|null{
  if(value===null)return null;
  const raw=object(value);
  switch(raw.kind){
    case "always":case "command_success":case "stdout_changed":keys(raw,["kind"]);return {kind:raw.kind};
    case "command_exit_code":
      keys(raw,["kind","exitCode"]);
      if(typeof raw.exitCode!=="number"||!Number.isSafeInteger(raw.exitCode)||raw.exitCode<-2147483648||raw.exitCode>2147483647)throw new Error("Invalid exit code.");
      return {kind:raw.kind,exitCode:raw.exitCode};
    case "stdout_contains":
      keys(raw,["kind","value"]);return {kind:raw.kind,value:text(raw.value,10000)};
    case "stdout_regex":{
      keys(raw,["kind","pattern","flags"]);
      const pattern=text(raw.pattern,10000);
      const flags=raw.flags===undefined?undefined:text(raw.flags,8);
      new RegExp(pattern,flags);
      return {kind:raw.kind,pattern,...(flags===undefined?{}:{flags})};
    }
    default:throw new Error("Invalid condition.");
  }
}
function decisionPreset(value:unknown):DecisionPreset{
  if(value!=="openrouter"&&value!=="openai"&&value!=="gemini"&&value!=="custom")throw new Error("Invalid preset.");
  return value;
}
function decisionProfileBody(value:unknown):DecisionProfileUpdate{
  const raw=object(value);keys(raw,["label","preset","baseUrl","savedModels","apiKey"]);
  const models=raw.savedModels;
  if(models!==undefined&&(!Array.isArray(models)||models.length>50))throw new Error("Invalid saved models.");
  return {
    ...(raw.label===undefined?{}:{label:text(raw.label,80)}),
    ...(raw.preset===undefined?{}:{preset:decisionPreset(raw.preset)}),
    ...(raw.baseUrl===undefined?{}:{baseUrl:raw.baseUrl===null||raw.baseUrl===""?null:text(raw.baseUrl,2048)}),
    ...(models===undefined?{}:{savedModels:(models as unknown[]).map(model=>text(model,256))}),
    ...(raw.apiKey===undefined?{}:{apiKey:raw.apiKey===null?null:text(raw.apiKey,4096)})
  };
}
function decisionBody(value:unknown):DecisionFilter{
  const raw=object(value);keys(raw,["enabled","prompt"]);
  if(typeof raw.enabled!=="boolean")throw new Error("Invalid Decision filter.");
  return {enabled:raw.enabled,prompt:raw.prompt===""?"":text(raw.prompt,4000)};
}
function githubKind(value:unknown){
  if(value!=="issues"&&value!=="pulls")throw new Error("Invalid GitHub item kind.");
  return value;
}
function filePath(value:unknown):string{
  return relativePath(text(value,1024));
}
export async function workspaceSource(client:NexusApiClient,scope:WorkspaceScope):Promise<FileSource>{
  const raw=object(scope);
  if(raw.kind==="shared-skill"){
    keys(raw,["kind","packageId"]);return {kind:"shared-skill",packageId:text(raw.packageId,128)};
  }
  const rootId=text(raw.rootId,128);
  if(raw.kind==="thread"){keys(raw,["kind","threadId","rootId"]);return threadSource(client,text(raw.threadId),rootId);}
  if(raw.kind==="project"||raw.kind==="repository-skill"){
    keys(raw,raw.kind==="project"?["kind","projectId","rootId"]:["kind","projectId","rootId","skillName"]);
    const projectId=text(raw.projectId,128);
    await verifyProjectRoot(client,projectId,rootId);
    return raw.kind==="project"?{kind:"project",projectId,rootId}:{kind:"repository-skill",projectId,checkoutRootId:rootId,skillName:text(raw.skillName,128)};
  }
  throw new Error("Invalid file scope.");
}
async function verifyProjectRoot(client:NexusApiClient,projectId:string,rootId:string){
  const result=await client.listProjectRoots(projectId);
  if(result.projectId!==projectId||!result.roots.some(root=>root.rootId===rootId))throw new Error("Project root unavailable.");
}
async function contextLocation(client:NexusApiClient,scope:ContextScope):Promise<ContextLocation>{
  const raw=object(scope);
  if(raw.kind==="shared"){keys(raw,["kind"]);return {kind:"shared"};}
  if(raw.kind==="repository"){
    keys(raw,["kind","projectId","rootId"]);
    const rootId=text(raw.rootId,128),projectId=text(raw.projectId,128);
    await verifyProjectRoot(client,projectId,rootId);
    return {kind:"repository",rootId,projectId};
  }
  throw new Error("Invalid context scope.");
}
function definitionScope(location:ContextLocation,value:unknown,write=false):PromptScope {
  if(location.kind==="repository"&&value==="repo")return "repo";
  if(location.kind==="shared"&&(value==="user"||!write&&value==="common"))return value;
  throw new Error("Invalid definition scope.");
}
function fileMutation(raw:unknown):Exclude<FileMutation,{action:"upload"}>{
  const item=object(raw);
  filePath(item.path);
  switch(item.action){
    case "create-file":case "create-directory":keys(item,["action","path"]);break;
    case "save":
      keys(item,["action","path","revision","text"]);revision(item.revision);
      if(typeof item.text!=="string"||Buffer.byteLength(item.text)>512*1024)throw new Error("Invalid file text.");
      break;
    case "move":case "duplicate":
      keys(item,["action","path","revision","destination"]);revision(item.revision);filePath(item.destination);break;
    case "trash":keys(item,["action","path","revision"]);revision(item.revision);break;
    default:throw new Error("Invalid file action.");
  }
  return raw as Exclude<FileMutation,{action:"upload"}>;
}
function inputBody(raw: unknown): ConversationInput {
  const value=object(raw);
  keys(value,["text","fileRefs","artifactIds","invocations"]);
  if(typeof value.text!=="string"||value.text.length>200_000)throw new Error("Invalid input text.");
  if(!Array.isArray(value.fileRefs)||value.fileRefs.length>20||!Array.isArray(value.artifactIds)||value.artifactIds.length>20||
     (value.invocations!==undefined&&(!Array.isArray(value.invocations)||value.invocations.length>20)))throw new Error("Invalid input references.");
  for(const ref of value.fileRefs){
    const item=object(ref);
    keys(item,["kind","rootId","path","revision","startLine","endLine"]);
    text(item.rootId,128);relativePath(text(item.path,1024));
    if(item.kind!==undefined&&item.kind!=="file"&&item.kind!=="directory")throw new Error("Invalid file kind.");
    if(item.revision!==undefined)text(item.revision,128);
    if(item.startLine!==undefined)number(item.startLine);
    if(item.endLine!==undefined)number(item.endLine);
  }
  for(const artifact of value.artifactIds)text(artifact,128);
  // Invocation references are validated against the authoritative daemon catalog and its strict schema.
  for(const ref of (value.invocations as unknown[]|undefined)??[]){
    const item=object(ref);
    if(item.kind==="subagent"){
      keys(item,["kind","selection"]);
      const selection=object(item.selection);
      if(selection.kind==="named"){
        keys(selection,["kind","scope","name","revision"]);
        text(selection.name);text(selection.revision,64);
        if(!["common","user","repository"].includes(String(selection.scope)))throw new Error("Invalid invocation scope.");
      }else if(selection.kind==="model"){
        keys(selection,["kind","settings"]);
        const settings=object(selection.settings);
        keys(settings,["backend","model","reasoningEffort","sandbox"]);
        backend(settings.backend);text(settings.model);
        if(settings.reasoningEffort!==null)text(settings.reasoningEffort,32);
        if(!["read-only","workspace-write","danger-full-access"].includes(String(settings.sandbox)))throw new Error("Invalid sandbox.");
      }else throw new Error("Invalid subagent selection.");
    }else{
      if(item.kind!=="skill"&&item.kind!=="prompt")throw new Error("Invalid invocation kind.");
      keys(item,["kind","scope","id","name","revision"]);
      if(!["common","user","repository"].includes(String(item.scope)))throw new Error("Invalid invocation scope.");
      text(item.id);text(item.name);text(item.revision,64);
    }
  }
  if(!value.text.trim()&&!(value.invocations as unknown[]|undefined)?.length)throw new Error("Input required.");
  return raw as ConversationInput;
}
function forkBody(raw:unknown):ForkRequest{
  const value=object(raw);
  keys(value,["boundary","intent","clientRequestId","target"]);
  text(value.clientRequestId,150);
  const intent=object(value.intent);
  if(intent.kind==="regenerate"){
    keys(intent,["kind","assistantMessageId"]);
    if(value.boundary!==undefined||value.target!==undefined||number(intent.assistantMessageId)===0)throw new Error("Invalid regeneration.");
    return raw as ForkRequest;
  }
  const boundary=object(value.boundary);
  if(boundary.kind==="latest"){
    keys(boundary,["kind","expectedSeq"]);number(boundary.expectedSeq);
  }else if(boundary.kind==="beforeInput"||boundary.kind==="afterMessage"){
    keys(boundary,["kind","messageId","revision"]);number(boundary.messageId);number(boundary.revision);
  }else throw new Error("Invalid fork boundary.");
  if(intent.kind==="edit"){
    keys(intent,["kind","text"]);
    if(typeof intent.text!=="string"||intent.text.length>200_000)throw new Error("Invalid edit.");
  }else if(intent.kind==="fork"&&intent.text!==undefined){
    keys(intent,["kind","text"]);
    if(typeof intent.text!=="string"||!intent.text.trim()||intent.text.length>200_000)throw new Error("Invalid fork intent.");
  }else{
    keys(intent,["kind"]);
    if(intent.kind!=="fork"&&intent.kind!=="retry")throw new Error("Invalid fork intent.");
  }
  if(value.target!==undefined){
    const target=object(value.target);
    keys(target,["rootId","workingDirectory"]);text(target.rootId,128);
    if(target.workingDirectory!==undefined)relativePath(target.workingDirectory);
  }
  return raw as ForkRequest;
}
export function operations(client: NexusApiClient, serverId: string, deviceId:string, receipts: SendReceipts): ApiMethods {
  const operation=(kind:PendingOperation["kind"],requestId:string):PendingOperation=>({kind,requestId:text(requestId,160),deviceId});
  const runRequest=<T>(thread:string,record:PendingOperation,payload:unknown,replay:boolean,fn:()=>Promise<T>)=>
    receipts.exclusive(serverId,thread,async()=>{
      const first=await receipts.reserve(serverId,thread,record,payload,replay);
      try{return await fn();}
      catch(error){
        // A replay error does not determine whether the original submission succeeded.
        if(first&&isDefiniteSubmissionRejection(error))await receipts.finish(serverId,thread,record);
        throw error;
      }
    });
  const checkRequest=<T>(thread:string,record:PendingOperation,fn:()=>Promise<T>)=>
    receipts.exclusive(serverId,thread,async()=>{
      const pending=await receipts.pending(serverId,thread);
      if(pending&&(pending.kind!==record.kind||pending.requestId!==record.requestId||
         (pending.deviceId&&pending.deviceId!==deviceId)))throw new Error("The original request identity is required.");
      return fn();
    });
  return {
    listBots: () => client.listBots(),
    getBot: id => client.getBot(text(id,128)),
    updateBot: (id, raw) => {
      const value=object(raw);
      keys(value,["expectedRevision","name","dailyWakeLimit","projectIds","agentsMd","memoryMd"]);
      if(value.name!==undefined)text(value.name,80);
      number(value.expectedRevision);
      if(value.dailyWakeLimit!==undefined)number(value.dailyWakeLimit,1000);
      if(value.projectIds!==undefined&&value.projectIds!==null){
        if(!Array.isArray(value.projectIds)||value.projectIds.length>100)throw new Error("Invalid projects.");
        value.projectIds.forEach(project=>text(project,128));
      }
      // Empty files are allowed; the Host enforces the byte limits.
      for(const key of ["agentsMd","memoryMd"])if(value[key]!==undefined&&(typeof value[key]!=="string"||(value[key] as string).length>65_536))throw new Error("Invalid Bot file.");
      return client.updateBot(text(id,128),raw);
    },
    pauseBot: id => client.pauseBot(text(id,128)),
    resumeBot: id => client.resumeBot(text(id,128)),
    stopAllBot: id => client.stopAllBot(text(id,128)),
    deleteBot: id => client.deleteBot(text(id,128)),
    resetBotHome: id => client.resetBotHome(text(id,128)),
    markBotSeen: (id,passive) => client.markBotSeen(text(id,128), passive===true),
    undoBotMemory: id => client.undoBotMemory(text(id,128)),
    answerBotAsk: (botId, askId, answer) => client.answerBotAsk(text(botId,128), text(askId,128), text(answer,4000)),
    dismissBotAsk: (botId, askId) => client.dismissBotAsk(text(botId,128), text(askId,128)),
    listBotNeedsYou: () => client.listBotNeedsYou(),
    getBotMessagingRoutes: () => client.getBotMessagingRoutes(),
    updateBotMessagingRoutes: raw => {
      const value = object(raw);
      const action = value.action === undefined ? "replace" : text(value.action, 16);
      const requestId = text(value.requestId, 128);
      const expectedRevision = number(value.expectedRevision);
      if (value.dryRun !== undefined && typeof value.dryRun !== "boolean") throw new Error("Invalid dryRun flag.");
      const dryRun = value.dryRun === true ? true : undefined;
      const kinds = (items: unknown) => {
        if (!Array.isArray(items) || items.length < 1 || items.length > 3) throw new Error("Invalid message kinds.");
        const valid = items.map(item => {
          if (item !== "info" && item !== "question" && item !== "handoff") throw new Error("Invalid message kind.");
          return item;
        });
        if (new Set(valid).size !== valid.length) throw new Error("Duplicate message kinds.");
        return valid;
      };
      if (action === "allow") {
        keys(value, ["action", "requestId", "expectedRevision", "dryRun", "from", "to", "kinds", "allowReply"]);
        if (value.allowReply !== undefined && typeof value.allowReply !== "boolean") throw new Error("Invalid allowReply flag.");
        return client.updateBotMessagingRoutes({
          action: "allow", requestId, expectedRevision, ...(dryRun ? { dryRun } : {}),
          from: text(value.from, 128), to: text(value.to, 128), kinds: kinds(value.kinds),
          ...(value.allowReply !== undefined ? { allowReply: value.allowReply } : {})
        });
      }
      if (action === "deny") {
        keys(value, ["action", "requestId", "expectedRevision", "dryRun", "from", "to"]);
        return client.updateBotMessagingRoutes({
          action: "deny", requestId, expectedRevision, ...(dryRun ? { dryRun } : {}),
          from: text(value.from, 128), to: text(value.to, 128)
        });
      }
      if (action === "replace") {
        keys(value, ["action", "requestId", "expectedRevision", "dryRun", "enabled", "defaultAction", "routes"]);
        if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("Invalid enabled flag.");
        if (value.defaultAction !== undefined && value.defaultAction !== "deny") throw new Error("Invalid defaultAction.");
        if (!Array.isArray(value.routes) || value.routes.length > 90) throw new Error("Invalid routes.");
        const routes = value.routes.map(item => {
          const entry = object(item);
          keys(entry, ["from", "to", "enabled", "kinds", "allowReply"]);
          if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") throw new Error("Invalid route enabled flag.");
          if (entry.allowReply !== undefined && typeof entry.allowReply !== "boolean") throw new Error("Invalid route allowReply flag.");
          return {
            from: text(entry.from, 128), to: text(entry.to, 128), kinds: kinds(entry.kinds),
            ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
            ...(entry.allowReply !== undefined ? { allowReply: entry.allowReply } : {})
          };
        });
        return client.updateBotMessagingRoutes({
          action: "replace", requestId, expectedRevision, ...(dryRun ? { dryRun } : {}),
          ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
          ...(value.defaultAction !== undefined ? { defaultAction: "deny" } : {}),
          routes
        });
      }
      throw new Error("Invalid messaging route action.");
    },
    listBotMessagingChanges: () => client.listBotMessagingChanges(),
    approveBotMessageProposal: (proposalId, raw) => {
      const value = object(raw);
      keys(value, ["expectedRevision", "requestId"]);
      return client.approveBotMessageProposal(text(proposalId, 128), {
        expectedRevision: number(value.expectedRevision),
        requestId: text(value.requestId, 128)
      });
    },
    revertBotMessageChange: (changeId, raw) => {
      const value = object(raw);
      keys(value, ["expectedRevision", "requestId"]);
      return client.revertBotMessageChange(text(changeId, 128), {
        expectedRevision: number(value.expectedRevision),
        requestId: text(value.requestId, 128)
      });
    },
    listBotThreads: () => client.listConversations({botFilter:"bots",limit:100}),
    listProjects: () => client.listProjects(),
    searchMessages: (id, q) => client.searchMessages(text(id), text(q,200)),
    listNavigation: filter=>{
      const raw=object(filter);
      keys(raw,["limit","cursor","q","projectId","unassigned","archived","activity"]);
      for(const key of ["unassigned","archived","activity"])if(raw[key]!==undefined&&typeof raw[key]!=="boolean")throw new Error("Invalid navigation filter.");
      if(raw.projectId&&raw.unassigned||raw.activity&&(raw.cursor||raw.q||raw.projectId||raw.unassigned||raw.archived))throw new Error("Conflicting navigation filters.");
      const limit=raw.limit===undefined?20:number(raw.limit,100);
      if(limit<1)throw new Error("Invalid page size.");
      return client.listNavigation({limit,...(raw.cursor!==undefined?{cursor:text(raw.cursor)}:{}),...(raw.q?{q:text(raw.q,200)}:{}),...(raw.projectId!==undefined?{projectId:text(raw.projectId,128)}:{}),unassigned:raw.unassigned===true,archived:raw.archived===true,activity:raw.activity===true});
    },
    listProjectFolders: (path, cursor) => client.listProjectFolders({
      ...(path === undefined ? {} : {path: pathText(path)}),
      ...(cursor === undefined ? {} : {cursor: text(cursor, 4096)})
    }),
    previewProjectDestination:(path,folderName)=>client.listProjectFolders({path:pathText(path),folderName:projectFolder(folderName)}),
    lookupProjectRepository:input=>{
      const raw=object(input);
      if(raw.kind==="git"){keys(raw,["kind","url"]);return client.lookupProjectRepository({kind:"git",url:text(raw.url,2048)});}
      if(raw.kind==="github"){keys(raw,["kind","repository"]);return client.lookupProjectRepository({kind:"github",repository:text(raw.repository,2048)});}
      throw new Error("Invalid repository type.");
    },
    submitProjectCreation:input=>{
      const raw=object(input);keys(raw,["requestId","source","parentPath","folderName"]);
      const requestId=operationId(raw.requestId),parentPath=pathText(raw.parentPath),folderName=projectFolder(raw.folderName),source=object(raw.source);
      if(source.kind==="new")keys(source,["kind"]);
      else if(source.kind==="clone"){keys(source,["kind","remoteUrl"]);text(source.remoteUrl,2048);}
      else throw new Error("Invalid project source.");
      const payload={requestId,parentPath,folderName,source:input.source};
      return runRequest(PROJECT_CREATION_SLOT,operation("project-creation",requestId),payload,false,()=>client.submitProjectCreation(payload));
    },
    getProjectCreation:id=>checkRequest(PROJECT_CREATION_SLOT,operation("project-creation",operationId(id)),()=>client.getProjectCreation(id)),
    acknowledgeProjectCreation:id=>receipts.exclusive(serverId,PROJECT_CREATION_SLOT,async()=>{
      const requestId=operationId(id),pending=await receipts.pending(serverId,PROJECT_CREATION_SLOT);
      if(!pending||pending.kind!=="project-creation"||pending.requestId!==requestId||pending.deviceId!==deviceId)throw new Error("Original request required.");
      const receipt=await client.getProjectCreation(requestId);
      if(receipt.id!==requestId||receipt.status==="running")throw new Error("Project creation is not complete.");
      await receipts.finish(serverId,PROJECT_CREATION_SLOT,pending);
    }),
    createProject: (path, name) => client.createProject({path: pathText(path), ...(name === undefined ? {} : {name: text(name, 200)})}),
    renameProject: (projectId,name)=>client.updateProject(text(projectId),{name:text(name,200)}),
    setProjectPinned: (projectId,pinned)=>client.updateProject(text(projectId),{pinned:pinned===true}),
    setProjectIcon:(projectId,iconPath)=>{
      if(iconPath!==null&&!isProjectIconPath(iconPath))throw new Error("Choose a PNG, JPEG, WebP or GIF inside the project.");
      return client.updateProject(text(projectId),{iconPath:iconPath===null?null:text(iconPath,1024)});
    },
    unregisterProject: projectId=>{
      const project=text(projectId);
      return receipts.exclusive(serverId,"project:"+project,async()=>{
        if(await receipts.pending(serverId,"project:"+project))throw new Error("Resolve the pending project operation first.");
        return client.deleteProject(project);
      });
    },
    listProjectWorktrees: projectId => client.listProjectWorktrees(text(projectId)),
    patchConversation: (threadId, raw) => {
      const value = object(raw);
      keys(value, ["expectedRevision", "title", "pinned", "archived","abandonExecution"]);
      number(value.expectedRevision);
      if (value.title !== undefined && value.title !== null) text(value.title, 512);
      for (const field of ["pinned", "archived"]) if (value[field] !== undefined && typeof value[field] !== "boolean") throw new Error("Invalid thread setting.");
      if(value.abandonExecution!==undefined&&(value.abandonExecution!==true||value.archived!==true))throw new Error("Invalid execution abandonment.");
      return client.patchConversation(text(threadId), raw);
    },
    deleteConversation: (threadId, revision) => client.deleteConversation(text(threadId), number(revision)),
    getUnifiedUsage: () => client.getUnifiedUsage(),
    getUsageAnalyticsSummary: query => client.getUsageAnalyticsSummary(usageAnalyticsQuery(query)),
    listBotUsageAnalytics: query => client.listBotUsageAnalytics(usageAnalyticsQuery(query)),
    listThreadUsageAnalytics: query => client.listThreadUsageAnalytics(threadUsageAnalyticsQuery(query)),
    listSkillUsageAnalytics: query => client.listSkillUsageAnalytics(skillUsageAnalyticsQuery(query)),
    getThreadUsageAnalytics: (conversationId, query) => client.getThreadUsageAnalytics(text(conversationId, 128), usageAnalyticsQuery(query)),
    listWorkspaceFiles:async(scope,path,includeHidden)=>client.listFiles(await workspaceSource(client,scope),relativePath(path),undefined,includeHidden===true),
    readWorkspaceBinary:async(scope,path)=>{
      const source=await workspaceSource(client,scope);
      const binary=await client.fetchAuthenticatedBinary(client.getFileDownloadUrl(source,filePath(path)),{maxBytes:25*1024*1024});
      return {bytes:binary.bytes,mimeType:binary.mimeType,sizeBytes:binary.sizeBytes};
    },
    readProjectIcon:async(projectId,rootId,iconPath,useThumbnail)=>{
      const id=text(projectId),root=text(rootId),rel=filePath(iconPath);
      if(!isProjectIconPath(rel))throw new Error("Invalid project icon path.");
      const url=useThumbnail
        ?client.getProjectIconUrl(id,rel)
        :client.getFileDownloadUrl({kind:"project",projectId:id,rootId:root},rel);
      const binary=await client.fetchAuthenticatedBinary(url,{maxBytes:useThumbnail?PROJECT_ICON_MAX_BYTES:25*1024*1024});
      return {bytes:binary.bytes,mimeType:binary.mimeType,sizeBytes:binary.sizeBytes};
    },
    searchWorkspaceFiles:async(scope,query,mode)=>{
      if(mode!=="name"&&mode!=="content")throw new Error("Invalid search mode.");
      return client.searchFiles(await workspaceSource(client,scope),text(query,200),mode);
    },
    readWorkspaceFile:async(scope,path,startLine,expectedRevision,revealSensitive)=>client.readFileContent(await workspaceSource(client,scope),filePath(path),{
      startLine:number(startLine),endLine:startLine+199,...(expectedRevision?{revision:text(expectedRevision,128)}:{}),...(revealSensitive===true?{revealSensitive:true}:{})
    }),
    readEditableFile:async(scope,path,token)=>client.readEditableFile(await workspaceSource(client,scope),filePath(path),revision(token)),
    mutateWorkspaceFile:async(scope,token,raw)=>client.mutateFile(await workspaceSource(client,scope),revision(token),fileMutation(raw)),
    listGitCommits:async(threadId,rootId)=>client.listGitCommits(await gitProject(client,threadId,rootId),rootId),
    getCommitDiff:async(threadId,rootId,sha,offset,expectedRevision)=>{
      if(!/^[a-f0-9]{40}$/.test(text(sha,40)))throw new Error("Invalid commit.");
      return client.getGitDiff(await gitProject(client,threadId,rootId),{rootId,comparison:"commit",commitSha:sha,lineOffset:number(offset),lineLimit:250,...(expectedRevision?{revision:text(expectedRevision)}:{})});
    },
    listGitHubItems:async(projectId,kind,state,page)=>{
      if(!["open","closed","merged","all"].includes(state))throw new Error("Invalid item state.");
      return client.listGitHubItems(text(projectId,128),githubKind(kind),state,number(page,1000));
    },
    getGitHubItem:async(projectId,kind,itemNumber)=>client.getGitHubItem(text(projectId,128),githubKind(kind),number(itemNumber)),
    workOnGitHubItem:(projectId,kind,itemNumber,requestId)=>{
      const project=text(projectId),request=operationId(requestId),item=githubKind(kind),n=number(itemNumber);
      return receipts.exclusive(serverId,"project:"+project,async()=>{
        await receipts.reserve(serverId,"project:"+project,operation("project",request),{kind:item,number:n});
        return client.workOnGitHubItem(project,item,n,request);
      });
    },
    submitWorktreeOperation:(projectId,input)=>{
      const raw=object(input);operationId(raw.requestId);
      if(raw.action==="create"){
        keys(raw,["action","requestId","folderName","branch","createBranch"]);
        text(raw.folderName,100);text(raw.branch,200);
        if(typeof raw.createBranch!=="boolean")throw new Error("Invalid branch mode.");
      }else if(raw.action==="remove"){
        keys(raw,["action","requestId","rootId","expectedRevision"]);text(raw.rootId,128);revision(raw.expectedRevision);
      }else throw new Error("Invalid worktree operation.");
      const project=text(projectId);
      return receipts.exclusive(serverId,"project:"+project,async()=>{
        await receipts.reserve(serverId,"project:"+project,operation("project",input.requestId),input);
        return client.submitWorktreeOperation(project,input);
      });
    },
    getWorktreeOperation:(projectId,requestId)=>client.getWorktreeOperation(text(projectId),operationId(requestId)),
    acknowledgeWorktreeOperation:async(projectId,requestId)=>{
      const project=text(projectId),request=operationId(requestId);
      await receipts.exclusive(serverId,"project:"+project,async()=>{
        const pending=await receipts.pending(serverId,"project:"+project);
        if(!pending||pending.kind!=="project"||pending.deviceId!==deviceId||pending.requestId!==request)throw new Error("The original device is required.");
        const receipt=await client.getWorktreeOperation(project,request);
        if(receipt.requestId!==request||receipt.status==="running")throw new Error("Operation is not complete.");
        await receipts.finish(serverId,"project:"+project,pending);
      });
    },
    listProjectSkills:async(scope)=>{
      const location=await contextLocation(client,scope);
      if(location.kind!=="repository")throw new Error("Project context required.");
      return client.listProjectSkills(location.projectId,location.rootId);
    },
    getSharedContextSettings:(runtime)=>client.getSharedContextSettings(undefined,runtime===true),
    updateSharedSkill:(id,expectedRevision,mode)=>{
      if(!["auto","manual","disabled"].includes(mode))throw new Error("Invalid skill mode.");
      return client.updateSharedSkill(text(id,128),{expectedRevision:revision(expectedRevision),mode});
    },
    createMcpFromPreset:raw=>{
      const input=object(raw);keys(input,["preset","label","backends","expectedRevision","confirm","mode","clientId","clientSecretEnv","scopes"]);
      if(input.confirm!==true||!Array.isArray(input.backends)||!input.backends.length||input.backends.length>4)throw new Error("Invalid MCP preset.");
      const mode=input.mode===undefined?undefined:input.mode==="oauth"||input.mode==="native"?input.mode:(()=>{throw new Error("Invalid MCP mode.");})();
      const clientId=typeof input.clientId==="string"&&input.clientId.trim()?text(input.clientId.trim(),2048):undefined;
      const clientSecretEnv=typeof input.clientSecretEnv==="string"&&input.clientSecretEnv.trim()?text(input.clientSecretEnv.trim(),128):undefined;
      const scopes=Array.isArray(input.scopes)?input.scopes.map(s=>text(String(s).trim(),256)).filter(Boolean):undefined;
      return client.createMcpFromPreset({
        preset:text(input.preset,64),label:text(input.label,100),backends:input.backends.map(backend),expectedRevision:revision(input.expectedRevision),confirm:true,
        ...(mode?{mode}:{}),...(clientId?{clientId}:{}),...(clientSecretEnv?{clientSecretEnv}:{}),...(scopes?.length?{scopes}:{}),
      });
    },
    removeMcpDefinition:(id,expectedRevision)=>client.removeMcpDefinition(text(id,128),revision(expectedRevision)),
    updateSharedMcp:(id,expectedRevision,enabled,coexistenceRevision)=>{
      if(typeof enabled!=="boolean")throw new Error("Invalid MCP state.");
      return client.updateSharedMcp(text(id,128),{expectedRevision:revision(expectedRevision),enabled,...(coexistenceRevision===undefined?{}:{coexistenceRevision:revision(coexistenceRevision)})});
    },
    updateMcpBinding:(id,kind,expectedRevision,enabled,coexistenceRevision)=>{
      if(typeof enabled!=="boolean")throw new Error("Invalid MCP state.");
      return client.updateMcpBinding(text(id,128),backend(kind),{expectedRevision:revision(expectedRevision),enabled,...(coexistenceRevision===undefined?{}:{coexistenceRevision:revision(coexistenceRevision)})});
    },
    updateMcpBackend:(kind,expectedRevision,enabled,coexistenceRevision)=>{
      if(typeof enabled!=="boolean")throw new Error("Invalid MCP state.");
      return client.updateMcpBackend(backend(kind),{expectedRevision:revision(expectedRevision),enabled,...(coexistenceRevision===undefined?{}:{coexistenceRevision:revision(coexistenceRevision)})});
    },
    updateNativeMcp:(id,expectedRevision,enabled,coexistenceRevision)=>{
      if(typeof enabled!=="boolean")throw new Error("Invalid MCP state.");
      return client.updateNativeMcp(text(id,128),{expectedRevision:revision(expectedRevision),enabled,...(coexistenceRevision===undefined?{}:{coexistenceRevision:revision(coexistenceRevision)})});
    },
    startNativeMcpLogin:(connectionId,kind,expectedRevision,mode)=>client.startNativeMcpLogin({connectionId:text(connectionId,128),backend:backend(kind),expectedRevision:revision(expectedRevision),...(mode==="host_browser"||mode==="relay"?{mode}:{})}),
    getNativeMcpLogin:id=>client.getNativeMcpLogin(text(id,64)),
    submitNativeMcpCallback:(id,callbackUrl)=>client.submitNativeMcpCallback(text(id,64),text(callbackUrl,4096)),
    cancelNativeMcpLogin:id=>client.cancelNativeMcpLogin(text(id,64)),
    changeCodexApps:action=>client.changeCodexApps(action),
    setupWorkspace:backend=>client.setupWorkspace(backend),
    getNativeMcpStatus:()=>client.getNativeMcpStatus(),
    getMcpOAuthStatuses:()=>client.getMcpOAuthStatuses(),
    getMcpOAuthStatus:id=>client.getMcpOAuthStatus(text(id,128)),
    startMcpOAuth:id=>client.startMcpOAuth(text(id,128)),
    completeMcpOAuth:(id,callbackUrl)=>client.completeMcpOAuth(text(id,128),text(callbackUrl,16384)),
    cancelMcpOAuth:id=>client.cancelMcpOAuth(text(id,128)),
    signOutMcpOAuth:id=>client.signOutMcpOAuth(text(id,128)),
    publishSharedSkills:()=>client.publishSharedSkills(),
    previewExternalSkills:source=>client.previewExternalSkills(externalSkillSource(source)),
    applyExternalSkills:raw=>{
      const input=object(raw);
      keys(input,["source","commit","selections","expectedRevision","updateName","confirm"]);
      if(input.confirm!==true||!Array.isArray(input.selections)||!input.selections.length||input.selections.length>100)throw new Error("Invalid Skill selection.");
      const commit=input.commit===null?null:text(input.commit,64);
      if(commit!==null&&!/^[a-f0-9]{40,64}$/.test(commit))throw new Error("Invalid source commit.");
      const selections=input.selections.map(raw=>{
        const value=object(raw);keys(value,["name","path","digest"]);
        return {name:text(value.name,128),path:relativePath(value.path),digest:revision(value.digest)};
      });
      return client.applyExternalSkills({source:externalSkillSource(input.source),commit,selections,expectedRevision:revision(input.expectedRevision),
        ...(input.updateName!==undefined?{updateName:text(input.updateName,128)}:{}),confirm:true});
    },
    uninstallExternalSkill:(name,expectedRevision)=>client.uninstallExternalSkill(text(name,128),revision(expectedRevision)),
    listHooks:async(scope)=>client.listHooks(await contextLocation(client,scope)),
    requestHookAccess:async(scope)=>client.requestHookAccess(await contextLocation(client,scope)),
    closeHookAccess:async(scope)=>client.closeHookAccess(await contextLocation(client,scope)),
    createHook:async(scope,raw)=>{
      const input=object(raw);keys(input,["rootToken","definition","script"]);
      const definition=object(input.definition);keys(definition,["name","description","event","command","args","backends","timeoutSeconds"]);
      if(!["PreToolUse","PostToolUse"].includes(String(definition.event))||!["node","sh","bash"].includes(String(definition.command))||
        !Array.isArray(definition.args)||definition.args.length<1||definition.args.length>32||
        !Array.isArray(definition.backends)||!definition.backends.length||definition.backends.length>4||
        typeof definition.timeoutSeconds!=="number"||!Number.isInteger(definition.timeoutSeconds)||definition.timeoutSeconds<1||definition.timeoutSeconds>30||
        typeof input.script!=="string"||input.script.length>128*1024)throw Error("Invalid Hook source");
      return client.createHook(await contextLocation(client,scope),{rootToken:revision(input.rootToken),script:input.script,
        definition:{name:text(definition.name,64),description:text(definition.description,500),
          event:definition.event as "PreToolUse"|"PostToolUse",command:definition.command as "node"|"sh"|"bash",
          args:definition.args.map(value=>text(value,4096)),backends:definition.backends.map(backend),timeoutSeconds:definition.timeoutSeconds}});
    },
    saveHookFile:async(scope,id,raw)=>{
      const input=object(raw);keys(input,["rootToken","expectedDigest","name","revision","text"]);
      if(typeof input.text!=="string"||input.text.length>128*1024)throw Error("Invalid Hook source");
      return client.saveHookFile(await contextLocation(client,scope),text(id,80),{rootToken:revision(input.rootToken),expectedDigest:revision(input.expectedDigest),
        name:relativePath(input.name),revision:revision(input.revision),text:input.text});
    },
    getHookSource:async(scope,id)=>client.getHookSource(await contextLocation(client,scope),text(id,80)),
    approveHook:async(scope,id,rev,digest,backends)=>{
      if(!Array.isArray(backends)||!backends.length||backends.length>4)throw new Error("Invalid Hook backends");
      return client.approveHook(await contextLocation(client,scope),text(id,80),revision(rev),revision(digest),backends.map(backend));
    },
    setHookEnabled:async(scope,id,rev,kind,enabled)=>{
      if(typeof enabled!=="boolean")throw new Error("Invalid Hook enablement");
      return client.setHookEnabled(await contextLocation(client,scope),text(id,80),revision(rev),backend(kind),enabled);
    },
    revokeHook:async(scope,id,rev)=>client.revokeHook(text(id,80),revision(rev),await contextLocation(client,scope)),
    publishHooks:async(scope,rev,onlyBackends)=>{
      if(onlyBackends!==undefined&&(!Array.isArray(onlyBackends)||!onlyBackends.length||onlyBackends.length>4||new Set(onlyBackends).size!==onlyBackends.length))
        throw new Error("Invalid Hook backends");
      return client.publishHooks(await contextLocation(client,scope),revision(rev),onlyBackends?.map(backend));
    },
    listPrompts:async(scope)=>client.listPrompts(await contextLocation(client,scope)),
    listSubagents:async(scope)=>client.listSubagents(await contextLocation(client,scope)),
    getPrompt:async(scope,entryScope,name)=>{
      const location=await contextLocation(client,scope);
      return client.getPrompt(location,definitionScope(location,entryScope),text(name,128));
    },
    getSubagent:async(scope,entryScope,name)=>{
      const location=await contextLocation(client,scope);
      return client.getSubagent(location,definitionScope(location,entryScope),text(name,128));
    },
    savePrompt:async(scope,entryScope,name,content,expectedRevision)=>{
      const location=await contextLocation(client,scope);
      return client.savePrompt(location,definitionScope(location,entryScope,true) as "repo"|"user",text(name,128),text(content,200_000),expectedRevision===null?null:revision(expectedRevision));
    },
    deletePrompt:async(scope,entryScope,name,expectedRevision)=>{
      const location=await contextLocation(client,scope);
      return client.deletePrompt(location,definitionScope(location,entryScope,true) as "repo"|"user",text(name,128),revision(expectedRevision));
    },
    saveSubagent:async(scope,entryScope,name,metadata,instructions,expectedRevision)=>{
      const location=await contextLocation(client,scope),raw=object(metadata);
      keys(raw,["description","backend","model","reasoningEffort","sandbox"]);text(raw.description,2000);backend(raw.backend);text(raw.model,256);
      if(raw.reasoningEffort!==null)text(raw.reasoningEffort,32);
      if(!["read-only","workspace-write","danger-full-access"].includes(String(raw.sandbox)))throw new Error("Invalid sandbox.");
      return client.saveSubagent(location,definitionScope(location,entryScope,true) as "repo"|"user",text(name,128),metadata,text(instructions,200_000),expectedRevision===null?null:revision(expectedRevision));
    },
    deleteSubagent:async(scope,entryScope,name,expectedRevision)=>{
      const location=await contextLocation(client,scope);
      return client.deleteSubagent(location,definitionScope(location,entryScope,true) as "repo"|"user",text(name,128),revision(expectedRevision));
    },
    createSkill:async(scope,input)=>{
      const raw=object(input);keys(raw,["name","description","instructions","rootToken"]);
      text(raw.name,128);text(raw.description,2000);text(raw.instructions,128*1024);revision(raw.rootToken);
      return client.createSkill(await contextLocation(client,scope),input);
    },
    getSkillPackage:async(scope,name)=>client.getSkillPackage(await contextLocation(client,scope),text(name,128)),
    deleteSkill:async(scope,name,expectedRevision)=>client.deleteSkill(await contextLocation(client,scope),text(name,128),revision(expectedRevision)),
    getSystemActivity:()=>client.getSystemActivity(),
    getActivityHistory:beforeId=>client.getActivityHistory(beforeId===undefined?undefined:number(beforeId)),
    listTaskExecutions:before=>{
      if(before!==undefined){const raw=object(before);keys(raw,["createdAt","id"]);text(raw.createdAt,128);text(raw.id);}
      return client.listTaskExecutions(before);
    },
    getDecisionModel:()=>client.getDecisionModel(),
    createDecisionProfile:input=>{
      const fields=decisionProfileBody(input);
      if(!fields.preset||fields.apiKey===null)throw new Error("Invalid connection.");
      return client.createDecisionProfile({...fields,preset:fields.preset,apiKey:fields.apiKey});
    },
    updateDecisionProfile:(id,input)=>client.updateDecisionProfile(text(id,64),decisionProfileBody(input)),
    deleteDecisionProfile:id=>client.deleteDecisionProfile(text(id,64)),
    setActiveDecisionModel:input=>{
      const raw=object(input);keys(raw,["profileId","model","enabled"]);
      if(raw.enabled!==undefined&&typeof raw.enabled!=="boolean")throw new Error("Invalid enabled state.");
      return client.setActiveDecisionModel({
        ...(raw.profileId===undefined?{}:{profileId:text(raw.profileId,64)}),
        ...(raw.model===undefined?{}:{model:text(raw.model,256)}),
        ...(raw.enabled===undefined?{}:{enabled:raw.enabled})});
    },
    testDecisionModel:profileId=>client.testDecisionModel(profileId===undefined?undefined:text(profileId,64)),
    listDecisionModelModels:input=>{
      if(input===undefined)return client.listDecisionModelModels();
      const raw=object(input);keys(raw,["preset","baseUrl","profileId"]);
      const preset=raw.preset===undefined?undefined:decisionPreset(raw.preset);
      const baseUrl=raw.baseUrl===undefined||raw.baseUrl===null||raw.baseUrl===""?null:text(raw.baseUrl,2048);
      return client.listDecisionModelModels({...(preset?{preset}:{}),baseUrl,
        ...(raw.profileId===undefined?{}:{profileId:text(raw.profileId,64)})});
    },
    getProviderManagement:()=>client.getProviderManagement(),
    getProviderPermissions:kind=>client.getProviderPermissions(backend(kind)),
    updateProviderPermissions:async(kind,expected,changes)=>{
      const b=backend(kind),raw=object(changes);
      const current=await client.getProviderPermissions(b);
      if(current.revision!==expected)throw new NexusApiError("conflict","Permissions changed");
      if(!Object.keys(raw).length||Object.keys(raw).length>32)throw new Error("Invalid permission changes.");
      for(const [id,value] of Object.entries(raw)){
        const field=current.fields.find(f=>f.id===id);
        if(!field?.writable||typeof value!=="string"||!field.choices.includes(value))throw new Error("Invalid permission choice.");
      }
      return client.updateProviderPermissions(b,text(expected,128),changes);
    },
    getOpencodeLoginOptions:()=>client.getOpencodeLoginOptions(),
    startProviderOperation:(kind,action,selection,apiKey)=>{
      const b=backend(kind);
      if(!["login","update","install","enable"].includes(action))throw new Error("Invalid provider action.");
      if(selection!==undefined){
        if(b!=="opencode"||action!=="login")throw new Error("Invalid login selection.");
        const raw=object(selection);keys(raw,["integrationId","methodId"]);text(raw.integrationId,256);text(raw.methodId,256);
      }
      if(apiKey!==undefined){
        if(b!=="opencode"||action!=="login"||!selection)throw new Error("Invalid key registration.");
        text(apiKey,4096);
      }
      return client.startProviderOperation(b,action,selection,apiKey);
    },
    listProviderOperations:()=>client.listProviderOperations(),
    getProviderOperation:id=>client.getProviderOperation(text(id)),
    submitProviderCode:(id,code)=>client.submitProviderCode(text(id),text(code,4096)),
    cancelProviderOperation:id=>client.cancelProviderOperation(text(id)),
    getHostManagement:()=>client.getHostManagement(),
    getProjectRoots:()=>client.getProjectRoots(),
    updateProjectRoots:(expected,roots)=>{
      if(!Array.isArray(expected)||!Array.isArray(roots)||roots.length>16)throw new Error("Invalid project folders.");
      return client.updateProjectRoots(expected.map(value=>text(value,1024)),roots.map(value=>text(value,1024)));
    },
    getHostDevices:()=>client.getHostDevices(),
    revokeHostDevice:id=>{
      if(text(id)===deviceId)throw new Error("Use Disconnect for the current device.");
      return client.revokeHostDevice(id);
    },
    setHostPower:input=>{
      const raw=object(input);keys(raw,["keepAwake","displayAwake","closedLid","expectedRevision","resume"]);
      for(const key of ["keepAwake","displayAwake","closedLid"])if(typeof raw[key]!=="boolean")throw new Error("Invalid power intent.");
      if(raw.resume!==undefined&&typeof raw.resume!=="boolean")throw new Error("Invalid resume intent.");
      number(raw.expectedRevision);
      return client.setHostPower(input);
    },
    checkHostUpdate:()=>client.checkHostUpdate(),
    requestHostUpdate:(expected,target)=>{
      for(const sha of [expected,target])if(!/^[a-f0-9]{40}$/.test(text(sha,40)))throw new Error("Invalid Git revision.");
      return client.requestHostUpdate(expected,target);
    },
    requestRestart:force=>{
      if(typeof force!=="boolean")throw new Error("Invalid restart action.");
      return client.requestRestart(force);
    },
    getScheduledTask:id=>client.getScheduledTask(text(id)),
    createScheduledTask:input=>{
      const raw=object(input);keys(raw,["name","message","schedule","enabled","deleteAfterRun","conversationId","botId"]);
      const hasBot=raw.botId!==undefined;
      const hasConv=raw.conversationId!==undefined;
      if(hasBot===hasConv)throw new Error("Specify either conversationId or botId.");
      const payload=hasBot
        ? {...taskSettings(raw),botId:text(raw.botId)}
        : {...taskSettings(raw),conversationId:text(raw.conversationId)};
      const record=operation("schedule-creation",randomUUID());
      // The server create endpoint has no idempotency key. Retain an unresolved
      // marker across restart instead of automatically resubmitting it.
      return runRequest(SCHEDULE_CREATION_SLOT,record,payload,false,async()=>{
        const result=await client.createScheduledTask(payload);
        const matches="botId" in payload
          ? result.target.kind==="bot"&&result.target.botId===payload.botId
          : result.conversationId===payload.conversationId;
        if(!result.id||!matches)throw new NexusApiError("uncertain","Invalid schedule response");
        await receipts.finish(serverId,SCHEDULE_CREATION_SLOT,record);
        return result;
      });
    },
    updateScheduledTask:(id,input)=>{
      const raw=object(input);keys(raw,["name","message","schedule","enabled","deleteAfterRun","expectedConfigVersion","condition","decision"]);
      return client.updateScheduledTask(text(id),{...taskSettings(raw),expectedConfigVersion:revision(raw.expectedConfigVersion),...(raw.condition===undefined?{}:{condition:conditionBody(raw.condition)}),
        ...(raw.decision===undefined?{}:{decision:decisionBody(raw.decision)})});
    },
    deleteScheduledTask:(id,version)=>client.deleteScheduledTask(text(id),revision(version)),
    testScheduledTask:(id,version)=>client.testScheduledTask(text(id),revision(version)),
    listAutomations:()=>client.listAutomations(),
    getAutomation:id=>client.getAutomation(text(id,256)),
    setAutomationEnabled:(id,enabled,version)=>{
      if(typeof enabled!=="boolean")throw new Error("Invalid enabled state.");
      return client.setAutomationEnabled(text(id,256),enabled,revision(version));
    },
    runAutomation:(id,version,requestId)=>client.runAutomation(text(id,256),revision(version),operationId(requestId)),
    testAutomation:(id,version)=>client.testAutomation(text(id,256),revision(version)),
    deleteAutomation:(id,version)=>client.deleteAutomation(text(id,256),revision(version)),
    listScheduledRuns:(beforeSeq,jobId)=>client.listScheduledRuns({...(beforeSeq===undefined?{}:{beforeSeq:number(beforeSeq)}),...(jobId===undefined?{}:{jobId:text(jobId,256)}),limit:30}),
    getScheduledRun:id=>client.getScheduledRun(text(id,256)),
    getTaskExecution:id=>client.getTaskExecution(text(id)),
    getTaskExecutionLogs:id=>client.getTaskExecutionLogs(text(id),200),
    cancelTaskExecution:id=>client.cancelTaskExecution(text(id)),
    listScheduledTasks:target=>{
      if(target===undefined)return client.listScheduledTasks();
      if(typeof target==="string")return client.listScheduledTasks(text(target));
      const raw=object(target);keys(raw,["conversationId","botId"]);
      return client.listScheduledTasks({
        ...(raw.conversationId!==undefined?{conversationId:text(raw.conversationId)}:{}),
        ...(raw.botId!==undefined?{botId:text(raw.botId)}:{})
      });
    },
    goalAction:(id,action,objective)=>{
      if(!["start","pause","resume","cancel"].includes(action))throw new Error("Invalid goal action.");
      return client.goalAction({conversationId:text(id),action,...(objective===undefined?{}:{objective:text(objective,200_000)})});
    },
    getGitStatus: async (threadId, rootId) => client.getGitStatus(await gitProject(client,threadId,rootId),rootId),
    getGitDiff: async (threadId, rootId, path, comparison, offset, revision) => {
      if (comparison !== "working" && comparison !== "staged") throw new Error("Invalid comparison.");
      return client.getGitDiff(await gitProject(client,threadId,rootId),{rootId,path:relativePath(path),comparison,lineOffset:number(offset),lineLimit:250,...(revision===undefined?{}:{revision:text(revision)})});
    },
    getSnapshot: id => client.getSnapshot(text(id)),
    getTimeline: (id, cursor) => client.getTimeline(text(id), timelineCursor(cursor)),
    getTimelineWork: (id, first, last, after) => client.getTimelineWork(text(id), { first: number(first), last: number(last), ...(after === undefined ? {} : { after: number(after) }), limit: 50 }),
    getInputTarget: (id, cursor) => client.getInputTarget(text(id), timelineCursor(cursor)),
    getInteractionHistory: (id, kind, before) => {
      if (kind !== "approval" && kind !== "question") throw new Error("Invalid interaction kind");
      return client.getInteractionHistory(text(id), { kind, limit: 20, ...(before === undefined ? {} : { before: text(before) }) });
    },
    createConversation: (projectId, rootId, title, cwd) => client.createConversation({
      ...(cwd === undefined ? {} : { cwd: pathText(cwd) }),
      ...(title === undefined ? {} : { title: text(title, 200) }),
      ...(projectId === undefined ? {} : { projectId: text(projectId) }),
      ...(rootId === undefined ? {} : { target: { rootId: text(rootId) } })
    }),
    createFreshThread: (id,expectedRevision,requestId)=>{
      const thread=text(id),sourceRevision=number(expectedRevision);
      const record={...operation("fresh-thread",requestId),sourceRevision};
      return runRequest(thread,record,{sourceRevision},true,async()=>{
        const result=await client.createFreshThread(thread,sourceRevision,record.requestId);
        await receipts.finish(serverId,thread,record);
        return result;
      });
    },
    sendMessage: (id,requestId,raw,intent)=>{
      if(intent!=="send"&&intent!=="steer")throw new Error("Invalid send intent.");
      const thread=text(id),record=operation("send",requestId);
      const input={...inputBody(raw),clientRequestId:record.requestId,intent};
      return runRequest(thread,record,input,false,async()=>{
        const result=await client.sendMessage(thread,input);
        if(["accepted","rejected"].includes(sendReceiptDisposition(result)))await receipts.finish(serverId,thread,record);
        return result;
      });
    },
    getSendRequest: (id,requestId)=>{
      const thread=text(id),record=operation("send",requestId);
      return checkRequest(thread,record,async()=>{
        const result=await client.getSendRequest(thread,record.requestId);
        if(["accepted","rejected","abandoned"].includes(sendReceiptDisposition(result)))
          await receipts.finish(serverId,thread,record);
        return result;
      });
    },
    getQueue: id=>client.getQueue(text(id)),
    enqueueInput: (id,raw)=>{
      const thread=text(id),value=object(raw);
      keys(value,["clientRequestId","expectedSettings","input"]);
      inputBody(value.input);
      if(value.expectedSettings!==undefined){
        const settings=object(value.expectedSettings);
        keys(settings,["revision","backend","model","reasoningEffort"]);
        number(settings.revision);backend(settings.backend);
        if(settings.model!==null)text(settings.model,256);
        if(settings.reasoningEffort!==null)text(settings.reasoningEffort,32);
      }
      const record=operation("queue",raw.clientRequestId);
      return runRequest(thread,record,raw,true,async()=>{
        const result=await client.enqueueInput(thread,raw);
        await receipts.finish(serverId,thread,record);
        return result;
      });
    },
    getQueueRequest: (id,requestId)=>{
      const thread=text(id),record=operation("queue",requestId);
      return checkRequest(thread,record,async()=>{
        const result=await client.getQueueRequest(thread,record.requestId);
        await receipts.finish(serverId,thread,record);
        return result;
      });
    },
    mutateQueue: (id,raw)=>{
      const value=object(raw);
      number(value.expectedRevision);
      if(value.action==="edit"){
        keys(value,["action","expectedRevision","itemId","input"]);text(value.itemId);inputBody(value.input);
      }else if(value.action==="remove"||value.action==="steer"){
        keys(value,["action","expectedRevision","itemId"]);text(value.itemId);
      }else if(value.action==="reorder"){
        keys(value,["action","expectedRevision","itemIds"]);
        if(!Array.isArray(value.itemIds)||value.itemIds.length>30)throw new Error("Invalid queue order.");
        value.itemIds.forEach(id=>text(id));
      }else{
        keys(value,["action","expectedRevision"]);
        if(!["pause","resume","clear"].includes(String(value.action)))throw new Error("Invalid queue action.");
      }
      return client.mutateQueue(text(id),raw);
    },
    createFork: async(id,raw)=>{
      const thread=text(id),input=forkBody(raw),record=operation("fork",input.clientRequestId);
      try{
        const result=await runRequest(thread,record,input,true,async()=>{
          const result=confirmForkReceipt(thread,await client.createFork(thread,input));
          const child=result.conversation.conversationId;
          // Transfer an unresolved child send to its own durable receipt before removing the parent request.
          if(result.sendStatus==="uncertain"||result.sendStatus==="reserved")
            await receipts.reserve(serverId,child,operation("send",record.requestId+":send"),undefined,true);
          await receipts.finish(serverId,thread,record);
          return result;
        });
        return {kind:"created",result};
      }catch(error){
        // Only a rejected, unaccepted regenerate operation may offer a new
        // explicit boundary. Never create a new request after an uncertain replay.
        if(input.intent.kind==="regenerate"&&error instanceof NexusApiError&&error.statusCode===409&&error.code==="regenerate_ambiguous_input"&&!(await receipts.pending(serverId,thread))){
          const details=object(error.details),items=details.candidates;
          if(!Array.isArray(items)||items.length<2||items.length>100)throw error;
          const candidates=items.map(value=>{
            const item=object(value);
            if(typeof item.textPreview!=="string"||item.textPreview.length>200)throw error;
            return {messageId:number(item.messageId),revision:number(item.revision),textPreview:item.textPreview,createdAt:text(item.createdAt,128)};
          });
          return {kind:"choose-input",candidates};
        }
        throw error;
      }
    },
    listBranches: id=>client.listBranches(text(id)),
    completeInput: (id,kind,query)=>{
      if(kind!=="file"&&kind!=="context"&&kind!=="subagent")throw new Error("Invalid completion kind.");
      if(typeof query!=="string"||query.length>1024)throw new Error("Invalid completion query.");
      return client.completeInput(text(id),kind,query);
    },
    askSideQuestion: (id, question) => client.askSideQuestion(text(id), text(question)),
    compactThread: (id, requestId) => client.compactConversation(text(id), text(requestId)),
    abortTurn: (id, turnId) => client.abortTurn(text(id), text(turnId)),
    getModels: kind => client.getModels(backend(kind)),
    patchSettings: (id, raw) => {
      const value = object(raw);
      keys(value, ["expectedRevision", "backend", "model", "reasoningEffort"]);
      number(value.expectedRevision);
      if (value.backend !== undefined && value.backend !== null) backend(value.backend);
      if (value.model !== undefined && value.model !== null) text(value.model);
      if (value.reasoningEffort !== undefined && value.reasoningEffort !== null) text(value.reasoningEffort, 32);
      return client.patchSettings(text(id), raw);
    },
    resolveInteraction: (id, interactionId, raw) => {
      const value = object(raw);
      if (value.kind === "approval") {
        keys(value, ["kind", "decision", "action", "message"]);
        if (value.decision !== "accept" && value.decision !== "decline") throw new Error("Invalid approval decision.");
        if (value.action !== undefined && !["accept", "accept_always", "decline", "interrupt"].includes(value.action as string)) throw new Error("Invalid approval action.");
        if (value.message !== undefined && (typeof value.message !== "string" || value.message.length > 4000)) throw new Error("Invalid approval message.");
      } else if (value.kind === "question") {
        keys(value, ["kind", "decision", "expectedRevision", "answers"]);
        number(value.expectedRevision);
        if (value.decision !== "answer" && value.decision !== "cancel") throw new Error("Invalid question decision.");
        if (value.answers !== undefined && (!Array.isArray(value.answers) || value.answers.length > 100 || value.answers.some(row => !Array.isArray(row) || row.length > 100 || row.some(answer => typeof answer !== "string" || answer.length > 20000)))) throw new Error("Invalid question answers.");
      } else throw new Error("Invalid interaction.");
      return client.resolveInteraction(text(id), text(interactionId), raw);
    }
  };
}

export function invokeOperation(client: NexusApiClient, serverId: string, deviceId:string, receipts: SendReceipts, method: unknown, args: unknown) {
  const allowed = operations(client, serverId, deviceId, receipts);
  if (typeof method !== "string" || !Object.hasOwn(allowed, method) || !Array.isArray(args) || args.length > 6 || JSON.stringify(args).length > (method==="mutateWorkspaceFile"?3_200_000:500_000)) throw new Error("Operation not allowed.");
  const fn = allowed[method as keyof ApiMethods] as (...input: unknown[]) => Promise<unknown>;
  return fn(...args);
}
