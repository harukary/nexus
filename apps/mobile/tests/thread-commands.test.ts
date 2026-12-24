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
  it("leaves input with references as ordinary input",()=>{
    expect(threadCommand(input("/fork",{artifactIds:["a"]}))).toBeNull();
  });
});
