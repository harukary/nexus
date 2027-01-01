import {completionChoices,completionToken} from "@nexus/client/composerCompletion";
import type {CompletionItem} from "@nexus/client/types";

import {describe,expect,it} from "vitest";
import {threadCommand} from "../../packages/client/src/queueUi";

const input=(text:string,extra:object={})=>({text,fileRefs:[],artifactIds:[],...extra});

describe("threadCommand",()=>{
  it("recognizes only exact commands and a non-empty side question",()=>{
    expect(threadCommand(input(" /new "))).toEqual({name:"new"});
    expect(threadCommand(input("/fork"))).toEqual({name:"fork"});
    expect(threadCommand(input("/compact"))).toEqual({name:"compact"});
    expect(threadCommand(input("/btw why is it\nslow?"))).toEqual({name:"btw",question:"why is it\nslow?"});
    for(const text of ["/btw","/btw   ","/compact now","/newer","explain /fork"])expect(threadCommand(input(text))).toBeNull();
  });
  it("offers refresh, compact and btw on Bot Home",()=>{
    expect(completionChoices([],"context","",true,true).map(choice=>choice.label)).toEqual(["refresh","compact","btw"]);
    expect(completionChoices([],"context","refresh",true)).toEqual([]);
    expect(threadCommand(input(" /refresh "),true)).toEqual({name:"refresh"});
    expect(threadCommand(input("/refresh",{artifactIds:["a"]}),true)).toBeNull();
    expect(threadCommand(input("/refresh"))).toBeNull();
    expect(threadCommand(input("/compact"),true)).toEqual({name:"compact"});
    expect(threadCommand(input("/btw why?"),true)).toEqual({name:"btw",question:"why?"});
    for(const text of [" /new ","/fork"])expect(threadCommand(input(text),true)).toBeNull();
  });
  it("leaves input with references as ordinary input",()=>{
    expect(threadCommand(input("/fork",{artifactIds:["a"]}))).toBeNull();
  });
});

describe("merged composer choices",()=>{
  const items=(...names:string[]):CompletionItem[]=>names.map(label=>({
    label,kind:"skill",detail:"user",description:"UI",reference:{kind:"skill",name:label,id:label,scope:"user",revision:"test"}
  }));
  it("orders /ui and preserves ties without mutating the response",()=>{
    const rows=items("browser","computer","contents-creation","mobile","ui-ux-design");
    const token=completionToken("/ui",{start:3,end:3})!;
    expect(completionChoices(rows,token.kind,token.query,true).map(x=>x.label))
      .toEqual(["ui-ux-design","browser","computer","contents-creation","mobile"]);
    expect(rows[0]?.label).toBe("browser");
  });
  it("interleaves local commands only for standalone slash tokens",()=>{
    expect(completionChoices(items("web-com","com"),"context"," COM ",true).map(x=>x.label))
      .toEqual(["com","compact","web-com"]);
    expect(completionChoices(items("thread-tools"),"context","thread",true).map(x=>x.label))
      .toEqual(["thread-tools","new","fork","btw"]);
    expect(completionChoices([],"context","new",false)).toEqual([]);
  });
  it("ranks returned subagents above detail-only matches",()=>{
    const agents:CompletionItem[]=["helper","cli:review"].map(label=>({
      kind:"subagent",label,detail:"review",description:null,
      reference:{kind:"subagent",selection:{kind:"named",scope:"user",name:label,revision:"test"}}
    }));
    expect(completionChoices(agents,"subagent","review",true).map(x=>x.label))
      .toEqual(["cli:review","helper"]);
  });
});
