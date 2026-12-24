import { useEffect, useRef, useState, useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { File, Folder, X, Puzzle, Bot, Paperclip, type LucideIcon } from "lucide-react";
import type { ConversationInput, InvocationRef, CompletionItem } from "@nexus/client/types";
import { unwrap, type HostStatus } from "../shared/bridge";
import { threadKey } from "./useThreadSync";
import { Modal } from "./Modal";
import {AttachmentChip} from "./AttachmentChip";
import {completionToken,consumeCompletion} from "@nexus/client/composerCompletion";
import {threadCommand,THREAD_COMMANDS} from "@nexus/client/queueUi";

export const emptyInput=():ConversationInput=>({text:"",fileRefs:[],artifactIds:[],invocations:[]});
export const hasInput=(input:ConversationInput)=>!!input.text.trim()||!!input.invocations?.length;
function invocationLabel(ref:InvocationRef){
  return ref.kind==="subagent"?(ref.selection.kind==="named"?ref.selection.name:ref.selection.settings.model):ref.name;
}
export function InputReferences({input,names={},change,disabled=false,includeArtifacts=true,host,openFile}:{openFile?:(rootId:string,path:string,line:number)=>void;host?:HostStatus;input:ConversationInput;names?:Record<string,string>;change?:(input:ConversationInput)=>void;disabled?:boolean;includeArtifacts?:boolean}){
  const chips:Array<{key:string;label:string;icon:LucideIcon;remove:()=>void;open?:()=>void}>=[
    ...input.fileRefs.map((ref,i)=>({key:"file:"+i,label:ref.path+(ref.startLine?":"+ref.startLine+(ref.endLine&&ref.endLine!==ref.startLine?"–"+ref.endLine:""):""),open:ref.kind!=="directory"&&openFile?()=>openFile(ref.rootId,ref.path,ref.startLine??1):undefined,icon:ref.kind==="directory"?Folder:File,remove:()=>change?.({...input,fileRefs:input.fileRefs.filter((_,j)=>i!==j)})})),
    ...(input.invocations??[]).map((ref,i)=>({key:"invocation:"+i,label:invocationLabel(ref),icon:ref.kind==="subagent"?Bot:Puzzle,remove:()=>change?.({...input,invocations:(input.invocations??[]).filter((_,j)=>i!==j)})})),
    ...(includeArtifacts&&!host?input.artifactIds.map((ref,i)=>({key:"artifact:"+i,label:names[ref]??"Attachment "+ref.slice(-8),icon:Paperclip,remove:()=>change?.({...input,artifactIds:input.artifactIds.filter((_,j)=>i!==j)})})):[])
  ];
  const attached=includeArtifacts&&host?input.artifactIds:[];
  if(!chips.length&&!attached.length)return null;
  return <div className="reference-chips">{attached.map((id,i)=><AttachmentChip key={id} host={host!} artifactId={id} name={names[id]??"Attachment "+id.slice(-8)} disabled={disabled} remove={change?()=>change({...input,artifactIds:input.artifactIds.filter((_,j)=>i!==j)}):undefined}/>)}{chips.map(chip=><span className="reference-chip" key={chip.key}><chip.icon size={13}/>{"open" in chip&&chip.open?<button className="reference-open" title={chip.label} onClick={chip.open}>{chip.label}</button>:<span title={chip.label}>{chip.label}</span>}{change&&<button aria-label={"Remove "+chip.label} disabled={disabled} className="icon-button" onClick={chip.remove}><X size={12}/></button>}</span>)}</div>;
}

export function ReferencePicker({host,threadId,input,selected,close}:{host:HostStatus;threadId:string;input:ConversationInput;selected:(item:ConversationInput)=>void;close:()=>void}){
  const [kind,setKind]=useState<"file"|"context"|"subagent">("file");
  const [search,setSearch]=useState("");
  const [query,setQuery]=useState("");
  useEffect(()=>{const timer=setTimeout(()=>setQuery(search),200);return()=>clearTimeout(timer);},[search]);
  const results=useQuery({
    queryKey:[...threadKey(host,threadId),"completion",kind,query],
    queryFn:()=>window.nexus.call(host.serverId,"completeInput",threadId,kind,query).then(unwrap)
  });
  const add=(item:CompletionItem)=>{const next=appendCompletion(input,item);if(next){selected(next);close();}};
  return <Modal title="Add reference" close={close}>
    <div className="inspector-tabs" role="tablist" aria-label="Reference types">{(["file","context","subagent"] as const).map(k=><button key={k} role="tab" aria-selected={kind===k} onClick={()=>{setKind(k);setSearch("");setQuery("");}}>{k==="file"?"Files":k==="context"?"Skills & prompts":"Subagents"}</button>)}</div>
    <input aria-label="Search references" value={search} maxLength={1024} onChange={e=>setSearch(e.target.value)} placeholder="Search on host" autoFocus/>
    <div className="completion-list">
      {results.isLoading&&<p className="empty-small">Loading…</p>}
      {results.isError&&<p className="error">Could not load references. <button onClick={()=>void results.refetch()}>Retry</button></p>}
      {results.data?.items.map((item,i)=>{
        const isFile=item.kind==="file"||item.kind==="directory";
        const unavailable=item.kind==="subagent"&&!!item.unavailable;
        const ref=item.reference;
        const duplicate=isFile?input.fileRefs.some(x=>JSON.stringify(x)===JSON.stringify(ref)):(input.invocations??[]).some(x=>JSON.stringify(x)===JSON.stringify(ref));
        const Icon=item.kind==="directory"?Folder:item.kind==="file"?File:item.kind==="subagent"?Bot:Puzzle;
        return <button className="completion-row" key={item.kind+":"+item.label+":"+i} disabled={unavailable||duplicate||(isFile?input.fileRefs.length>=20:(input.invocations??[]).length>=20)} onClick={()=>add(item)}><Icon size={17}/><span><strong>{item.label}</strong><small>{item.detail}{unavailable?" · "+item.unavailable:""}</small>{"description" in item&&item.description&&<small>{item.description}</small>}</span></button>;
      })}
      {results.data?.items.length===0&&<p className="empty-small">No matching references</p>}
      {results.data?.truncated&&<p className="empty-small">More results exist. Refine your search.</p>}
    </div>
  </Modal>;
}


// Selection is committed only after an explicit candidate choice; stale
// results may never consume a different token or write a different scope.
export function appendCompletion(input:ConversationInput,item:CompletionItem):ConversationInput|null{
 if(item.kind==="file"||item.kind==="directory"){
   if(input.fileRefs.length>=20||input.fileRefs.some(ref=>ref.rootId===item.reference.rootId&&ref.path===item.reference.path))return null;
   return {...input,fileRefs:[...input.fileRefs,item.reference]};
 }
 if(item.kind==="subagent"&&item.unavailable)return null;
 const ref=item.reference as InvocationRef;
 const invocations=input.invocations??[];
 if(invocations.length>=20||invocations.some(other=>JSON.stringify(other)===JSON.stringify(ref)))return null;
 return {...input,invocations:[...invocations,ref]};
}
export function ComposerTextInput({host,threadId,input,change,hasFileScope,disabled,submit,pasteFiles}:{host:HostStatus;threadId:string;input:ConversationInput;change:(value:ConversationInput)=>void;hasFileScope:boolean;disabled:boolean;submit:()=>void;pasteFiles?:(files:File[])=>void}){
 const ref=useRef<HTMLTextAreaElement>(null);
 const listId=useId();
 const [caret,setCaret]=useState({start:0,end:0});
 const [focused,setFocused]=useState(false);
 const [composing,setComposing]=useState(false);
 const [dismissed,setDismissed]=useState("");
 const [debounced,setDebounced]=useState("");
 const [index,setIndex]=useState(0);
 const command=threadCommand(input);
 const token=command&&command.name!=="btw"?null:completionToken(input.text,caret);
 const identity=token?JSON.stringify([threadId,token.start,token.raw]):"";
 const visible=!!token&&focused&&!composing&&!disabled&&dismissed!==identity&&(token.kind!=="file"||hasFileScope);
 useEffect(()=>{if(!visible)return;const timer=setTimeout(()=>setDebounced(identity),160);return()=>clearTimeout(timer);},[visible,identity]);
 useEffect(()=>{setIndex(0);},[identity]);
 const results=useQuery({queryKey:[...threadKey(host,threadId),"completion",token?.kind,token?.query],enabled:visible&&debounced===identity,queryFn:()=>window.nexus.call(host.serverId,"completeInput",threadId,token!.kind,token!.query).then(unwrap),staleTime:0,retry:false,gcTime:5000});
 // Every Thread update refetches. The same token keeps its list meanwhile, or Enter would insert a newline.
 const ready=visible&&debounced===identity&&!!results.data&&!results.isError;
 const candidates=ready?results.data?.items.filter(item=>appendCompletion(input,item)!==null)??[]:[];
 // Thread commands apply only when the slash token is the whole input.
 const commands=token?.kind==="context"&&token.start===0&&token.end===input.text.length?THREAD_COMMANDS.filter(item=>item.name.startsWith(token.query)):[];
 const total=commands.length+candidates.length;
 const active=Math.min(index,Math.max(0,total-1));
 const selectCommand=(name:string)=>{
   const text="/"+name+(name==="btw"?" ":"");
   setDismissed(identity);change({...input,text});
   requestAnimationFrame(()=>{if(ref.current){ref.current.focus();ref.current.setSelectionRange(text.length,text.length);syncCaret(ref.current);}});
 };
 const syncCaret=(node:HTMLTextAreaElement)=>setCaret({start:node.selectionStart,end:node.selectionEnd});
 const select=(item:CompletionItem)=>{
   if(!token||!ready||!ref.current)return;
   const node=ref.current;
   const text=consumeCompletion(input.text,{start:node.selectionStart,end:node.selectionEnd},token);
   const added=appendCompletion(input,item);
   if(text===null||!added)return;
   setDismissed(identity);change({...added,text});
   requestAnimationFrame(()=>{if(ref.current){ref.current.focus();ref.current.setSelectionRange(token.start,token.start);syncCaret(ref.current);}});
 };
 useEffect(()=>{if(visible)document.getElementById(listId+"-"+active)?.scrollIntoView({block:"nearest"});},[active,visible]);
 return <div className="composer-text-anchor">
   {visible&&<div id={listId} className="inline-completion" role="listbox" aria-label="Reference suggestions">
     <div className="completion-heading">{token.kind==="file"?"Files & folders":token.kind==="context"?"Commands, skills & prompts":"Subagents"}</div>
     {commands.map((item,i)=><button id={listId+"-"+i} role="option" aria-selected={i===active} className={"completion-row "+(i===active?"selected":"")} key={"command:"+item.name} onMouseDown={e=>e.preventDefault()} onClick={()=>selectCommand(item.name)}><span><strong>/{item.name}</strong><small>{item.description}</small></span></button>)}
     {!ready&&!results.isError?<p className="meta">Searching…</p>:results.isError?<button onMouseDown={e=>e.preventDefault()} onClick={()=>void results.refetch()}>Could not load · Retry</button>:candidates.length?candidates.map((item,i)=><button id={listId+"-"+(commands.length+i)} role="option" aria-selected={commands.length+i===active} className={"completion-row "+(commands.length+i===active?"selected":"")} key={item.kind+":"+item.label+":"+i} onMouseDown={e=>e.preventDefault()} onClick={()=>select(item)}><span><strong>{item.label}</strong><small>{item.detail}</small>{"description" in item&&item.description&&<small>{item.description}</small>}</span></button>):commands.length?null:<p className="meta">No available matches</p>}
   </div>}
   <textarea ref={ref} aria-label="Message" placeholder={host.state==="connected"?"Message Nexus…":host.name+" is not connected. Sending resumes after it reconnects."} value={input.text} rows={3} maxLength={200000} disabled={disabled} aria-expanded={visible} aria-controls={visible?listId:undefined} aria-activedescendant={visible&&total?listId+"-"+active:undefined} onFocus={e=>{setFocused(true);syncCaret(e.currentTarget);}} onBlur={()=>setFocused(false)} onSelect={e=>syncCaret(e.currentTarget)} onPaste={e=>{const files=Array.from(e.clipboardData.files);if(files.length&&pasteFiles){e.preventDefault();pasteFiles(files);}}} onCompositionStart={()=>setComposing(true)} onCompositionEnd={e=>{setComposing(false);syncCaret(e.currentTarget);}} onChange={e=>{change({...input,text:e.target.value});syncCaret(e.currentTarget);}} onKeyDown={e=>{
     if(e.nativeEvent.isComposing||composing||e.keyCode===229)return;
     if((e.metaKey||e.ctrlKey)&&e.key==="Enter"&&!e.repeat){e.preventDefault();submit();return;}
     if(!visible)return;
     if(e.key==="Escape"){e.preventDefault();setDismissed(identity);}
     else if(total&&(e.key==="ArrowDown"||e.key==="ArrowUp")){e.preventDefault();setIndex((active+(e.key==="ArrowDown"?1:-1)+total)%total);}
     else if(total&&e.key==="Enter"&&!e.shiftKey&&!e.altKey){e.preventDefault();if(active<commands.length)selectCommand(commands[active]!.name);else select(candidates[active-commands.length]!);}
   }}/>
 </div>;
}
