import {BACKEND_DISPLAY_ORDER,type InvocationRef} from "@nexus/client/types";

/** The draft stores the exact server reference, never a display label or an
 * instruction body. Identity ignores revisions so selecting a newer revision
 * replaces the old chip rather than adding a second invocation.
 */
export function invocationKey(ref:InvocationRef):string{
  if(ref.kind!=="subagent")return JSON.stringify([ref.kind,ref.scope,ref.id]);
  const selected=ref.selection;
  return selected.kind==="named"?JSON.stringify(["subagent",selected.scope,selected.name]):
    JSON.stringify(["subagent",selected.settings.backend,selected.settings.model,selected.settings.reasoningEffort,selected.settings.sandbox]);
}
export function invocationLabel(ref:InvocationRef):string{
  if(ref.kind!=="subagent")return "/"+ref.name+" · "+(ref.kind==="skill"?"Skill":"Prompt")+" · "+ref.scope;
  const selected=ref.selection;
  return selected.kind==="named"?"&"+selected.name+" · "+selected.scope:
    "&"+selected.settings.backend+":"+selected.settings.model+
      (selected.settings.sandbox==="read-only"?"":" · "+selected.settings.sandbox)+
      (selected.settings.reasoningEffort?" · "+selected.settings.reasoningEffort:"");
}

function record(value:unknown):Record<string,unknown>|null{
  return value!==null&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:null;
}
const revision=(value:unknown)=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const scope=(value:unknown)=>typeof value==="string"&&["common","user","repository"].includes(value);
export function isInvocationReference(value:unknown):value is InvocationRef{
  const ref=record(value);
  if(!ref)return false;
  if(ref.kind==="skill"||ref.kind==="prompt")return scope(ref.scope)&&typeof ref.id==="string"&&typeof ref.name==="string"&&revision(ref.revision);
  if(ref.kind!=="subagent")return false;
  const selected=record(ref.selection);
  if(!selected)return false;
  if(selected.kind==="named")return scope(selected.scope)&&typeof selected.name==="string"&&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(selected.name)&&revision(selected.revision);
  if(selected.kind!=="model")return false;
  const settings=record(selected.settings);
  if(!settings)return false;
  const effort=settings.reasoningEffort;
  return BACKEND_DISPLAY_ORDER.some(backend=>backend===settings.backend)&&typeof settings.model==="string"&&
    /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,255}$/.test(settings.model)&&
    ["read-only","workspace-write","danger-full-access"].some(mode=>mode===settings.sandbox)&&
    (effort===null||["none","minimal","low","medium","high","xhigh","max","ultra"].some(level=>level===effort))&&
    (settings.backend!=="opencode"||effort===null)&&
    (settings.backend!=="antigravity"||effort===null||["low","medium","high","xhigh","max"].some(level=>level===effort));
}
