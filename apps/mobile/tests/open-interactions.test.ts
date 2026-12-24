import {describe,expect,it} from "vitest";
import type {ConversationInteraction} from "@nexus/client/types";
import {openInteractions} from "../src/utils/openInteractions";

const item=(kind:"approval"|"question",status:string,current=true)=>({id:kind+":"+status+":"+current,kind,status,current}) as ConversationInteraction;

describe("open interactions",()=>{
  it("keeps only unresolved interactions of the current context",()=>{
    const items=[item("approval","pending"),item("approval","uncertain"),item("approval","accepted"),item("approval","declined"),
      item("approval","pending",false),item("question","open"),item("question","resolved")];
    expect(openInteractions(items).map(i=>i.id)).toEqual(["approval:pending:true","approval:uncertain:true","question:open:true"]);
  });
});
