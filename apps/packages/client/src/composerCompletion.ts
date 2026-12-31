import type {CompletionItem} from "./types";
import {BOT_HOME_COMMANDS,THREAD_COMMANDS} from "./queueUi";

/** Token completion never interprets an ordinary email or a slash inside an existing word. */
export type CompletionToken = { kind:"file"|"context"|"subagent"; start:number; end:number; query:string; raw:string };
export function completionToken(text:string,selection:{start:number;end:number}):CompletionToken|null{
  if(selection.start!==selection.end||selection.start<0||selection.start>text.length)return null;
  const end=selection.start;
  if(end<text.length&&!/\s/.test(text[end]!))return null;
  const preceding=text.slice(0,end);
  // Do not offer invocations while typing an open Markdown code span/fence.
  const ticks=preceding.match(/`+/g)??[];
  let openTicks=0;
  for(const run of ticks){if(openTicks===0)openTicks=run.length;else if(run.length===openTicks)openTicks=0;}
  if(openTicks)return null;
  const match=/(?:^|\s)([@/&])([^\s@&]*)$/.exec(text.slice(0,end));
  if(!match)return null;
  const marker=match[1]!,query=match[2]!;
  // Ignore double-slash and dot-prefixed paths; other tokens remain literal until a candidate is selected.
  if(query.length>1024||(marker==="/"&&(query.startsWith("/")||query.startsWith(".")||query.includes("\\"))))return null;
  const raw=marker+query;
  return {kind:marker==="@"?"file":marker==="&"?"subagent":"context",start:end-raw.length,end,query,raw};
}

/** A stale result cannot consume a token after editing or moving the caret. */
export function consumeCompletion(text:string,selection:{start:number;end:number},token:CompletionToken):string|null{
  const current=completionToken(text,selection);
  if(!current||current.start!==token.start||current.end!==token.end||current.raw!==token.raw)return null;
  const left=text.slice(0,token.start),right=text.slice(token.end);
  return left+(left.endsWith(" ")&&right.startsWith(" ")?right.slice(1):right);
}

/** Rank a name against a trimmed, lowercase query. Stable ties retain catalog order. */
export function nameRank(name:string,needle:string):number{
  if(!needle)return 0;
  const value=name.toLowerCase();
  if(value===needle)return 0;
  if(value.startsWith(needle))return 1;
  if(!value.includes(needle))return 4;
  return ["-","_","/",":"," "].some(separator=>value.includes(separator+needle))?2:3;
}

type Suggestion=CompletionItem|{kind:"command";label:string;description:string};

/** Host results may match metadata omitted from the response. Keep all of them,
 * and retain host order within each tier, including the native file ranking. */
export function completionChoices(items:CompletionItem[],kind:CompletionToken["kind"],query:string,commands:false):CompletionItem[];
export function completionChoices(items:CompletionItem[],kind:CompletionToken["kind"],query:string,commands:boolean,botHome?:boolean):Suggestion[];
export function completionChoices(items:CompletionItem[],kind:CompletionToken["kind"],query:string,commands:boolean,botHome=false):Suggestion[]{
  if(kind==="file")return items;
  const needle=query.trim().toLowerCase();
  const choices:Suggestion[]=[];
  if(kind==="context"&&commands){
    for(const {name,description} of botHome?BOT_HOME_COMMANDS:THREAD_COMMANDS){
      if(name.includes(needle)||description.toLowerCase().includes(needle))choices.push({kind:"command",label:name,description});
    }
  }
  return choices.concat(items).sort((a,b)=>nameRank(a.label,needle)-nameRank(b.label,needle));
}
