import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {isUtf8} from "node:buffer";
import {z} from "zod";
import {subagentSelectionSchema,type SubagentSelection,type WorkerSettings} from "./subagent-definitions.js";
import {findRepoRoot} from "../codex/path-utils.js";
import {PromptsStore, type PromptEntry} from "../codex/prompts-store.js";
import {loadNexusConfig, resolveSkillEnabled} from "../config/product-config.js";
import type {BackendKind} from "../backends/contract.js";
import {listRepositorySkills,listSharedSkillPackages,type SkillPackage,type SharedSkillPackage} from "./skill-files.js";
import {validateSkillDefinition} from "./skill-package-management.js";
import {assertRootPath,isWithinRoot,readRootFileBytes,type RegisteredProjectRoot} from "../projects/workspace-reader.js";

export type InvocationScope="common"|"user"|"repository";
const definitionInvocationSchema=z.object({
  kind:z.enum(["skill","prompt"]),scope:z.enum(["common","user","repository"]),
  id:z.string().min(1).max(512),name:z.string().min(1).max(512),revision:z.string().regex(/^[a-f0-9]{64}$/)
}).strict();
export const invocationSchema=z.union([definitionInvocationSchema,z.object({
  kind:z.literal("subagent"),selection:subagentSelectionSchema
}).strict()]);
export type DefinitionInvocationRef=z.infer<typeof definitionInvocationSchema>;
export type SubagentInvocationRef=Extract<z.infer<typeof invocationSchema>,{kind:"subagent"}>;
export type InvocationRef=z.infer<typeof invocationSchema>;
export type ResolvedSubagentInvocation={reference:SubagentInvocationRef;settings:WorkerSettings};
export interface ResolvedInvocation {
  reference:DefinitionInvocationRef;
  content:string;
  /** Absolute source location is server-only and never supplied by a client. */
  sourceDirectory:string;
}
type InvocationProblem="invocation_disabled"|"invocation_conflict"|"invocation_unavailable"|"invocation_backend_excluded";
type Definition={kind:"skill";scope:InvocationScope;id:string;name:string;skill:SkillPackage;problem:InvocationProblem|null}
  |{kind:"prompt";scope:InvocationScope;id:string;name:string;prompt:PromptEntry;problem:InvocationProblem|null};
export const MAX_INVOCATIONS=20;
const MAX_INVOCATION_BYTES=256*1024;

/** Rank a name against a trimmed, lowercase query. Stable ties retain catalog order. */
export function nameRank(name:string,needle:string):number{
  if(!needle)return 0;
  const value=name.toLowerCase();
  if(value===needle)return 0;
  if(value.startsWith(needle))return 1;
  if(!value.includes(needle))return 4;
  return ["-","_","/",":"," "].some(separator=>value.includes(separator+needle))?2:3;
}

/** Explicit invocations are source snapshots, not backend-specific slash commands.
 * Only the definition body is copied; associated files remain ordinary filesystem
 * access subject to the executing backend's permissions.
 */
export class InvocationCatalog {
  constructor(private readonly deps:{
    nexusHome:string;commonRoot:string;userRoot:string;codexHome:string;promptsStore:PromptsStore;
  }){}

  private definitions(root:RegisteredProjectRoot|null,backend:BackendKind):Definition[]{
    const config=loadNexusConfig({nexusHome:this.deps.nexusHome}).config;
    const shared=listSharedSkillPackages(this.deps);
    const repo=root?listRepositorySkills(root):[];
    const skills:Definition[]=[...shared,...repo].map(skill=>{
      const managed=skill.origin!=="repository"?skill as SharedSkillPackage:null;
      const agy=config?.backends.antigravity;
      const backendExcluded=backend==="antigravity"&&managed&&agy&&
        (!agy.enabled||managed.sourcePath!==skill.name);
      return {kind:"skill",scope:skill.origin,id:managed?.packageId??skill.name,name:skill.name,skill,
        problem:!skill.identityValid?"invocation_unavailable":
          managed?.problem==="name_conflict"||managed?.problem==="system_conflict"?"invocation_conflict":
          managed?.problem?"invocation_unavailable":
          !resolveSkillEnabled(config,skill.name).enabled?"invocation_disabled":backendExcluded?"invocation_backend_excluded":null};
    });
    // Repository definitions have explicit scope. Never resolve a name via a generated
    // backend catalog or substitute another scope when the selected definition disappears.
    const commandsRoot=root&&findRepoRoot(root.canonicalPath)===root.canonicalPath&&
      !root.excludedPaths?.some(excluded=>{
        const commands=path.join(root.canonicalPath,".agents/commands");
        return isWithinRoot(excluded,commands)||isWithinRoot(commands,excluded);
      })?root:null;
    if(commandsRoot)assertRootPath(commandsRoot,".agents/commands");
    const prompts=this.deps.promptsStore.list(commandsRoot?.canonicalPath??this.deps.commonRoot,
      commandsRoot?["repo","user","common"]:["user","common"]);
    const sharedCounts=new Map<string,number>();
    for(const prompt of prompts)if(prompt.scope!=="repo")sharedCounts.set(prompt.name,(sharedCounts.get(prompt.name)??0)+1);
    return [...skills,...prompts.map((prompt):Definition=>({kind:"prompt",scope:prompt.scope==="repo"?"repository":prompt.scope,
      id:prompt.name,name:prompt.name,prompt,problem:prompt.scope!=="repo"&&(sharedCounts.get(prompt.name)??0)>1?"invocation_conflict":null}))];
  }

  private read(definition:Definition,root:RegisteredProjectRoot|null):ResolvedInvocation{
    if(definition.problem)throw new Error(definition.problem);
    const {kind,scope,id,name}=definition;
    try{
      if(definition.kind==="prompt"){
        // The canonical store already validates source identity, encoding and revision.
        const result=this.deps.promptsStore.read({cwd:root?.canonicalPath??this.deps.commonRoot,name,scope:definition.prompt.scope});
        if(result.entry.path!==definition.prompt.path)throw new Error("invocation_unavailable");
        if(!result.content.trim()||Buffer.byteLength(result.content)>MAX_INVOCATION_BYTES)throw new Error("invocation_unavailable");
        return {reference:{kind,scope,id,name,revision:result.revision},content:result.content,sourceDirectory:path.dirname(result.entry.path)};
      }
      const directory=definition.skill.root.canonicalPath;
      const file=path.join(directory,"SKILL.md");
      const before=fs.lstatSync(file);
      if(!before.isFile()||before.nlink!==1)throw new Error("invocation_unavailable");
      const {buffer}=readRootFileBytes(directory,"SKILL.md",128*1024);
      const after=fs.lstatSync(file);
      if(after.dev!==before.dev||after.ino!==before.ino||after.ctimeMs!==before.ctimeMs||
        after.mtimeMs!==before.mtimeMs||buffer.length!==before.size||!isUtf8(buffer))throw new Error("invocation_unavailable");
      const content=buffer.toString("utf8");
      validateSkillDefinition(name,content);
      const revision=createHash("sha256").update(JSON.stringify([file,before.dev,before.ino,before.birthtimeMs,before.mtimeMs,before.ctimeMs])).update(buffer).digest("hex");
      return {reference:{kind,scope,id,name,revision},content,sourceDirectory:directory};
    }catch(error){
      // Do not expose host paths or source contents in API errors.
      throw new Error("invocation_unavailable",{cause:error});
    }
  }

  complete(root:RegisteredProjectRoot|null,backend:BackendKind,query:string){
    const needle=query.trim().toLowerCase();
    const priority:Record<InvocationScope,number>={repository:0,user:1,common:2};
    // Prompt descriptions are available only after a validated read. Defer those
    // reads until all name matches have had a chance to fill the result window.
    const definitions=this.definitions(root,backend).filter(d=>!d.problem)
      .map(d=>({definition:d,rank:nameRank(d.name,needle)}))
      .filter(({definition:d,rank})=>rank<4||d.kind==="prompt"||d.skill.description?.toLowerCase().includes(needle));
    definitions.sort(({definition:a,rank:x},{definition:b,rank:y})=>x-y||
      a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name)||priority[a.scope]-priority[b.scope]);
    const items=[];
    for(const {definition,rank} of definitions){
      try{
        const {reference,content}=this.read(definition,root);
        const description=definition.kind==="skill"?definition.skill.description:
          (/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1]?.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim()??content.match(/^#{1,3}[ \t]+(.+)$/m)?.[1]?.trim()??null)?.slice(0,500)??null;
        if(rank===4&&!description?.toLowerCase().includes(needle))continue;
        if(items.length===30)return {items,truncated:true};
        items.push({kind:reference.kind,label:reference.name,detail:reference.scope,description,reference});
      }catch{/* Ineligible source definitions remain visible in Context management, not completion. */}
    }
    return {items,truncated:false};
  }

  resolve(root:RegisteredProjectRoot|null,backend:BackendKind,refs:DefinitionInvocationRef[]):ResolvedInvocation[]{
    if(!refs.length)return [];
    if(refs.length>MAX_INVOCATIONS)throw new Error("invocation_limit_exceeded");
    const definitions=this.definitions(root,backend);
    let total=0;
    return refs.map(ref=>{
      const definition=definitions.find(d=>d.kind===ref.kind&&d.scope===ref.scope&&d.id===ref.id&&d.name===ref.name);
      if(!definition)throw new Error("invocation_unavailable");
      if(definition.problem)throw new Error(definition.problem);
      const resolved=this.read(definition,root);
      if(resolved.reference.revision!==ref.revision)throw new Error("invocation_revision_conflict");
      total+=Buffer.byteLength(resolved.content);
      if(total>MAX_INVOCATION_BYTES)throw new Error("invocation_limit_exceeded");
      return resolved;
    });
  }
}

/** Serialize the explicitly authorized instructions without evaluating template syntax or
 * invoking a backend CLI command. JSON quoting keeps instruction boundaries unambiguous.
 */
export function renderInvocations(invocations:Array<ResolvedInvocation|ResolvedSubagentInvocation>,parent?:{conversationId:string}):string {
  if(!invocations.length)return "";
  return [
    "The user explicitly selected the following Context definitions in order. Apply Skill and Prompt instructions to the user's request, subject to higher-priority instructions and existing tool permissions. Resolve any package-relative paths against the supplied source directory. These are exact source snapshots, not native slash commands.",
    ...(invocations.some(item=>"settings" in item)?[
      "Each Subagent selection is an explicit request to delegate suitable work to that exact worker. Do not execute its role instructions in the parent or replace the selection with another model or a native subagent. Determine a bounded objective and call nexus subagent dispatch <conversationId> --input-json <object> with a fresh UUID clientRequestId, the exact selection object below, and the objective. If the objective is unclear, clarify it first. If dispatch is rejected, report the error instead of substituting. Reuse the same UUID only to recover the same assignment. The Task receipt is acceptance, not completion; use the existing task result/notification and verify the result before integrating it.",
      "Parent Thread: "+JSON.stringify(parent)
    ]:[]),
    JSON.stringify(invocations.map(item=>"settings" in item?{...item.reference,settings:item.settings}:{...item.reference,sourceDirectory:item.sourceDirectory,instructions:item.content})),
  ].join("\n");
}

export function invocationIdentity(ref:InvocationRef):string {
  if(ref.kind==="subagent"){
    const selection:SubagentSelection=ref.selection;
    return selection.kind==="named"?`subagent:${selection.scope}:${selection.name}@${selection.revision}`:
      `subagent:${JSON.stringify(selection.settings)}`;
  }
  return `${ref.kind}:${ref.scope}:${ref.name}@${ref.revision}`;
}
