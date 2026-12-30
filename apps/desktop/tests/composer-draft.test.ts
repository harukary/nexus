import {describe,expect,it} from "vitest";
import type {ConversationSnapshot} from "@nexus/client/types";
import {appendArtifact,clearSubmittedDraft,composerAccess,editDraft,emptyInput} from "../src/renderer/composerDraft";

const snapshot={conversation:{}} as ConversationSnapshot;
const ready={data:snapshot,receiptReady:true,writeReady:true,operationBusy:false,uploading:false,pending:null};
const original={...emptyInput(),text:"sent",artifactIds:["old"]};

describe("Desktop composer",()=>{
  it("permits edits but no submission until both the upload and request settle",()=>{
    const pending={kind:"send",requestId:"one"} as const;
    expect(composerAccess({...ready,operationBusy:true,pending})).toEqual({editable:true,canSubmit:false,canAttach:true});
    for(const request of [pending,null]){
      expect(composerAccess({...ready,operationBusy:!!request,uploading:true,pending:request})).toEqual({editable:true,canSubmit:false,canAttach:false});
    }
    expect(composerAccess(ready)).toEqual({editable:true,canSubmit:true,canAttach:true});
  });

  it("retains local editing while offline or awaiting status, without admitting a new send",()=>{
    for(const kind of ["queue","send"] as const){
      expect(composerAccess({...ready,pending:{kind,requestId:"one"}})).toMatchObject({editable:true,canSubmit:false});
    }
    expect(composerAccess({...ready,writeReady:false})).toEqual({editable:true,canSubmit:false,canAttach:false});
  });

  it("locks missing, archived and uninitialized threads",()=>{
    const archived={...snapshot,conversation:{...snapshot.conversation,archivedAt:"now"}};
    for(const access of [composerAccess({...ready,data:undefined}),composerAccess({...ready,data:archived}),
      composerAccess({...ready,receiptReady:false})]){
      expect(access).toEqual({editable:false,canSubmit:false,canAttach:false});
    }
  });

  it("clears only the exact submitted object on acceptance in the addressed thread",()=>{
    const drafts={chat:original,other:original};
    expect(clearSubmittedDraft(drafts,"chat",original)).toEqual({chat:emptyInput(),other:original});
    for(const chat of [{...original,text:"next"},{...original},appendArtifact(original,"late"),emptyInput()]){
      const edited={...drafts,chat};
      expect(clearSubmittedDraft(edited,"chat",original)).toBe(edited);
    }
  });

  it("preserves typing, deletions and new uploads in either React update order",()=>{
    const edited={...original,text:"next",artifactIds:[]};
    const first=editDraft(appendArtifact(original,"new"),original,edited);
    const last=appendArtifact(editDraft(original,original,edited),"new");
    expect(first).toEqual({...edited,artifactIds:["new"]});
    expect(first).toEqual(last);
    expect(appendArtifact(last,"new")).toBe(last);
    expect(clearSubmittedDraft({chat:first},"chat",original).chat).toBe(first);
    const cleared=clearSubmittedDraft({chat:original},"chat",original).chat;
    expect(appendArtifact(cleared,"new")).toEqual({...emptyInput(),artifactIds:["new"]});
  });
});
