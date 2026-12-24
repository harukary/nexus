import {z} from "zod";
import {isMap,parseDocument,stringify} from "yaml";
import {MarkdownDefinitionStore,MarkdownStoreError,type MarkdownStoreOptions,type DefinitionEntry,type DefinitionScope} from "./markdown-store.js";
import type {AgentBackendPort} from "../backends/port.js";
import type {ModelInfo} from "../backends/contract.js";
import {listAllBackendModels} from "../backends/model-catalog.js";

const workerSettingsFields={
  backend:z.enum(["codex","claude","antigravity","opencode"]),
  model:z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]*$/),
  reasoningEffort:z.enum(["none","minimal","low","medium","high","xhigh","max","ultra"]).nullable(),
  sandbox:z.enum(["read-only","workspace-write","danger-full-access"]),
};
const workerSettingsBase=z.object(workerSettingsFields).strict();
function validateWorkerSettings(metadata:z.infer<typeof workerSettingsBase>,ctx:z.RefinementCtx){
  // The worker launcher must not accept a setting that it cannot transfer.
  if(metadata.backend==="opencode"&&metadata.reasoningEffort!==null)
    ctx.addIssue({code:"custom",path:["reasoningEffort"],message:"OpenCode worker does not support an explicit effort"});
  if(metadata.backend==="antigravity"&&metadata.reasoningEffort!==null&&
      !["low","medium","high","xhigh","max"].includes(metadata.reasoningEffort))
    ctx.addIssue({code:"custom",path:["reasoningEffort"],message:"Unsupported Antigravity worker effort"});
}
export const workerSettingsSchema=workerSettingsBase.superRefine(validateWorkerSettings);
export const subagentMetadataSchema=z.object({description:z.string().trim().min(1).max(2000),...workerSettingsFields}).strict().superRefine(validateWorkerSettings);
export type WorkerSettings=z.infer<typeof workerSettingsSchema>;
export const subagentSelectionSchema=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("named"),scope:z.enum(["common","user","repository"]),name:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  z.object({kind:z.literal("model"),settings:workerSettingsSchema}).strict()
]);
export type SubagentSelection=z.infer<typeof subagentSelectionSchema>;
export const subagentTaskProvenanceSchema=z.object({
  selection:subagentSelectionSchema,
  settings:workerSettingsSchema,
  parentGeneration:z.number().int().nonnegative(),
  projectId:z.string().nullable(),
  checkoutRoot:z.string().nullable(),
  requestHash:z.string().regex(/^[a-f0-9]{64}$/)
}).strict();
export type SubagentTaskProvenance=z.infer<typeof subagentTaskProvenanceSchema>;
export type SubagentMetadata=z.infer<typeof subagentMetadataSchema>;
export type SubagentDefinition=SubagentMetadata&{instructions:string};

export function parseSubagentDefinition(content:string):SubagentDefinition {
  const match=/^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  if(!match)throw new MarkdownStoreError("subagent_invalid_content","Missing Subagent frontmatter");
  const doc=parseDocument(match[1]??"");
  if(doc.errors.length||!isMap(doc.contents))throw new MarkdownStoreError("subagent_invalid_content","Invalid Subagent frontmatter");
  try{
    const value=doc.toJS({maxAliasCount:0}) as unknown;
    const parsed=subagentMetadataSchema.parse(value);
    const instructions=content.slice(match[0].length);
    if(!instructions.trim()||Buffer.byteLength(instructions)>128*1024||instructions.includes("\0"))
      throw new Error("Invalid instructions");
    return {...parsed,instructions};
  }catch(error){throw new MarkdownStoreError("subagent_invalid_content","Invalid Subagent definition",{cause:error instanceof Error?error.name:"invalid"});}
}
export function serializeSubagentDefinition(definition:SubagentDefinition):string {
  const {instructions,...metadata}=definition;
  const parsed=subagentMetadataSchema.parse(metadata);
  if(!instructions.trim()||Buffer.byteLength(instructions)>128*1024||instructions.includes("\0")||Buffer.from(instructions).toString("utf8")!==instructions)
    throw new MarkdownStoreError("subagent_invalid_content","Invalid Subagent instructions");
  return "---\n"+stringify(parsed,{lineWidth:0})+"---\n"+instructions;
}

export type SubagentProblem="invalid"|"conflict"|"unavailable";
export type SubagentAvailability="available"|"backend_unavailable"|"model_unavailable"|"effort_unavailable"|"unverified";
export type SubagentSummary=Pick<DefinitionEntry,"name"|"scope"|"origin"|"editable">&{
  metadata:SubagentMetadata|null;description:string|null;problem:SubagentProblem|null;
};

export class SubagentStore extends MarkdownDefinitionStore {
  constructor(options:Omit<MarkdownStoreOptions,"kind"|"codexHome">={}){super({...options,kind:"subagent"});}
  /** Shared names are reserved. Repository names are explicit overrides; a
   * conflicted shared definition is still readable for repair, never executable.
   */
  catalog(cwd:string,scopes:readonly DefinitionScope[]):SubagentSummary[]{
    const entries=this.list(cwd,scopes);
    const counts=new Map<string,number>();
    for(const entry of entries)if(entry.scope!=="repo")counts.set(entry.name,(counts.get(entry.name)??0)+1);
    return entries.map(({name,scope,origin,editable})=>{
      try{
        const {instructions:_,...metadata}=parseSubagentDefinition(this.read({cwd,name,scope}).content);
        return {name,scope,origin,editable,metadata,description:metadata.description,
          problem:scope!=="repo"&&(counts.get(name)??0)>1?"conflict":null};
      }catch(error){
        return {name,scope,origin,editable,metadata:null,description:null,
          problem:error instanceof MarkdownStoreError&&error.code==="subagent_invalid_content"?"invalid":"unavailable"};
      }
    });
  }
  resolve(input:{cwd:string;name:string;scope:DefinitionScope;revision:string}):{definition:SubagentDefinition;entry:DefinitionEntry;revision:string}{
    if(input.scope!=="repo"&&this.list(input.cwd,["common","user"]).filter(entry=>entry.name===input.name).length>1)
      throw new MarkdownStoreError("subagent_name_reserved","Conflicting shared Subagents");
    const found=this.read(input);
    if(found.revision!==input.revision)throw new MarkdownStoreError("subagent_revision_conflict","Subagent definition changed");
    return {entry:found.entry,revision:found.revision,definition:parseSubagentDefinition(found.content)};
  }
}

export function subagentModelAvailability(models:ModelInfo[],settings:WorkerSettings):SubagentAvailability {
  const model=models.find(model=>model.model===settings.model);
  if(!model)return "model_unavailable";
  if(settings.reasoningEffort!==null&&!(model.supportedReasoningEfforts??[]).some(effort=>effort.reasoningEffort===settings.reasoningEffort))
    return "effort_unavailable";
  return "available";
}

/** Model availability is a live observation, never a substitution or a launch guarantee. */
export async function observeSubagentAvailability(agent:AgentBackendPort,metadata:WorkerSettings):Promise<SubagentAvailability>{
  try{
    const configured=agent.listConfiguredBackends?.();
    if(configured&&!configured.includes(metadata.backend))return "backend_unavailable";
    const catalog=await listAllBackendModels(agent,metadata.backend);
    return subagentModelAvailability(catalog.data,metadata);
  }catch{return "unverified";}
}
