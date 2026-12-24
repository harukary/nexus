import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {describe,expect,it} from "vitest";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {applyTestMigrations,TEST_MIGRATIONS} from "../helpers/migrations.js";

describe("canonical Thread history",()=>{
  it("imports attributed history once with exact revision and artifact ownership; drops unowned transport rows",()=>{
    const store=new SqliteStore(":memory:");
    try {
      store.applyMigrations(TEST_MIGRATIONS.filter(m=>m.name<"010_"));
      store.migrate(`
        INSERT INTO conversations(workspace_id,conversation_id) VALUES ('default','parent'),('default','child');
        INSERT INTO conversation_backend_sessions(workspace_id,conversation_id,backend_kind,backend_session_id)
          VALUES ('default','parent','claude','native');
        INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status)
          VALUES ('default','parent',0,'claude','native','turn','completed');
        INSERT INTO conversation_message_bodies(id,text) VALUES(10,'__RA_OUTBOUND_V1__{"text":"Answer","mediaUrls":["https://example.test/a","/local/file","https://example.test/a"]}');
        INSERT INTO session_messages(id,workspace_id,thread_id,provider,direction,text,conversation_id,generation,turn_id,item_key,kind,phase,body_id,committed_seq,created_at)
          VALUES (20,'default','native','app-server','outbound','','parent',0,'turn','item','assistant','final',10,1,CURRENT_TIMESTAMP),
                 (21,'default','','app-server','outbound','','child',0,NULL,'inherited:20:0','assistant','final',10,2,CURRENT_TIMESTAMP),
                 (999,'default','orphan','ui','inbound','unowned',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,CURRENT_TIMESTAMP);
        UPDATE session_messages SET source_conversation_id='parent',source_message_id=20 WHERE id=21;
        INSERT INTO conversation_message_snapshots(workspace_id,conversation_id,message_id,revision,committed_seq,body_id,phase)
          VALUES ('default','parent',20,1,1,10,'final'),('default','child',21,1,2,10,'final');
      `);
      store.applyMigrations(TEST_MIGRATIONS);
      const repo=store.conversations;
      expect(repo.listMessages("default","parent",10)).toMatchObject([{messageId:20,text:"Answer",mediaUrls:["https://example.test/a"],turnId:"turn",execution:{backendKind:"claude",backendSessionId:"native",turnId:"turn"}}]);
      expect(repo.listMessages("default","child",10)).toMatchObject([{messageId:21,text:"Answer",turnId:null,execution:{backendKind:"claude",backendSessionId:"native",turnId:"turn"}}]);
      expect(()=>store.migrate("SELECT * FROM session_messages")).toThrow(/no such table/);
      expect(()=>store.migrate("SELECT * FROM session_message_history")).toThrow(/no such table/);
      expect(()=>store.migrate("INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,direction,kind,phase) VALUES('default','missing',0,'x','inbound','user','final')")).toThrow(/FOREIGN KEY/);
      const identity={workspaceId:"default",conversationId:"parent",actorId:"operator",requestId:"new"};
      repo.reserveSend({...identity,requestHash:"hash"});
      expect(repo.acceptedSend({...identity,origin:"human",inputKey:"new",text:"next",backendKind:"claude",backendSessionId:"native",turnId:"turn-2",mode:"start"}).messageId).toBeGreaterThan(999);
    }finally{store.close();}
  });

  it("renders the same offline history as the Thread API across backends without cross-workspace leakage",()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"canonical-history-"));
    const dbPath=path.join(dir,"history.sqlite");
    const store=new SqliteStore(dbPath);
    try {
      applyTestMigrations(store);
      const repo=store.conversations;
      const accept=(workspaceId:string,backendKind:"codex"|"claude",requestId:string,text:string)=>{
        const identity={workspaceId,conversationId:"thread",actorId:"operator",requestId};
        repo.reserveSend({...identity,requestHash:requestId});
        return repo.acceptedSend({...identity,origin:"human",inputKey:requestId,text,backendKind,backendSessionId:"shared-session",turnId:requestId,mode:"start"});
      };
      const input=accept("default","codex","input","Plain __RA_OUTBOUND_V1__ text");
      repo.upsertOutput({workspaceId:"default",conversationId:"thread",generation:0,backendKind:"codex",backendSessionId:"shared-session",turnId:"input",nativeItemId:"answer-id",itemKey:"answer",sourceKey:"answer",phase:"final",text:"Answer\nsecond line",mediaUrls:["https://example.test/a","file:///tmp/private"]});
      accept("default","claude","input2","Second provider");
      accept("other","codex","private","private needle");
      expect(repo.listMessages("default","thread",2).map(m=>m.text)).toEqual(["Answer\nsecond line","Second provider"]);
      expect(repo.getMessage("other","thread",input.messageId)).toBeNull();
      const db=new DatabaseSync(dbPath);
      try {
        expect(db.prepare("SELECT draft_text,body_id FROM conversation_messages WHERE id=?").get(input.messageId)).toMatchObject({draft_text:"",body_id:expect.any(Number)});
      }finally{db.close();}
      const run=(args:string[])=>execFileSync(process.execPath,["scripts/cli/ops/history-tool.mjs",...args,"--sqlite-path",dbPath,"--workspace-id","default"],{encoding:"utf8",cwd:process.cwd()});
      const rendered=run(["render","--conversation-id","thread","--full"]);
      expect(rendered).toContain("Plain __RA_OUTBOUND_V1__ text");
      expect(rendered).toContain("Answer\nsecond line");
      expect(rendered).toContain("Second provider");
      expect(rendered).not.toContain("private needle");
      expect(run(["search","--keyword","private needle"])).toContain("hits: 0");
      expect(repo.listMessages("default","thread",10)[1]).toMatchObject({mediaUrls:["https://example.test/a"],execution:{backendKind:"codex",itemId:"answer-id"}});
    }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
  });
});
