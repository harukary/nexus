import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {describe,expect,it} from "vitest";
import {SqliteStore} from "../../src/storage/sqlite.js";
import {applyTestMigrations} from "../helpers/migrations.js";
import {queueSendRequestId} from "../../src/storage/conversation-queue-repository.js";

describe("queue restart recovery",()=>{
  it("retains queued inputs and pause state; reconciles accepted claims without replay, and marks ambiguous claims uncertain",()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-queue-db-"));
    const db=path.join(dir,"fixture.db");
    let store=new SqliteStore(db);
    try{
      applyTestMigrations(store);
      const ws="default";
      const scope=(id:string)=>({workspaceId:ws,conversationId:id});
      const enqueue=(id:string,key:string)=>store.conversationQueue.enqueue(scope(id),{
        actorId:"authenticated_operator",requestId:key,requestHash:key,generation:0,
        input:{text:key,fileRefs:[],artifactIds:[]},target:null,settings:{backend:"codex",model:"fixture",reasoningEffort:null}
      });
      for(const id of ["accepted","uncertain","pending"])store.conversations.ensure(ws,id);
      const a=enqueue("accepted","a"),u=enqueue("uncertain","u"),p=enqueue("pending","p");
      store.conversationQueue.claim(scope("accepted"),a.id,a.revision);
      store.conversationQueue.claim(scope("uncertain"),u.id,u.revision);
      const reserve=(id:string,itemId:string)=>({ ...scope(id),actorId:"authenticated_operator",requestId:queueSendRequestId(itemId)});
      store.conversations.reserveSend({...reserve("accepted",a.id),requestHash:"a",input:{text:"a",fileRefs:[],artifactIds:[]}});
      store.conversations.acceptedSend({...reserve("accepted",a.id),origin:"human",inputKey:"queue:"+a.id,text:"a",backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});
      store.conversations.reserveSend({...reserve("uncertain",u.id),requestHash:"u",input:{text:"u",fileRefs:[],artifactIds:[]}});
      store.conversationQueue.pause(scope("pending"),"user");
      store.close();
      store=new SqliteStore(db);
      store.conversations.markStaleReservationsUncertain(ws);
      store.conversationQueue.recover(ws);
      expect(store.conversationQueue.get(scope("accepted"),a.id)).toMatchObject({status:"accepted",input:null});
      expect(store.conversationQueue.get(scope("uncertain"),u.id)).toMatchObject({status:"uncertain"});
      expect(store.conversationQueue.state(scope("uncertain"))).toMatchObject({paused:true,pauseReason:"queue_dispatch_unconfirmed"});
      expect(store.conversationQueue.state(scope("pending"))).toMatchObject({paused:true,items:[{id:p.id,status:"queued",input:{text:"p"}}]});
      expect(store.conversations.listMessages(ws,"accepted",10)).toHaveLength(1);
      expect(store.conversations.listMessages(ws,"uncertain",10)[0]?.phase).toBe("unconfirmed");
      expect(store.conversationQueue.claim(scope("uncertain"),u.id,u.revision)).toBeNull();
      expect(store.conversationQueue.claim(scope("pending"),p.id,p.revision)).toBeNull();
      store.conversationQueue.recover(ws);
      expect(store.conversations.listMessages(ws,"accepted",10)).toHaveLength(1);
    }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
  });

  it.each([false,true])("recovers competing Queue and Task reservations after actual process loss (accepted=%s)",(accepted)=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-composition-crash-"));
    const db=path.join(dir,"fixture.db");
    const marker=path.join(dir,"native-effect");
    const ws="default",id="composition";
    const scope={workspaceId:ws,conversationId:id};
    const taskId="746f4fdc-bd42-4dfa-8330-0971f6755e11";
    const taskIdentity={...scope,actorId:"legacy:task",requestId:"task:"+taskId+":finished"};
    let store:SqliteStore|undefined=new SqliteStore(db);
    try{
      applyTestMigrations(store);
      store.conversations.ensure(ws,id);
      const item=store.conversationQueue.enqueue(scope,{
        actorId:"authenticated_operator",requestId:"queued",requestHash:"queued",generation:0,
        input:{text:"queued",fileRefs:[],artifactIds:[]},target:null,
        settings:{backend:"codex",model:"fixture",reasoningEffort:null}
      });
      store.createTask({id:taskId,...scope,command:["true"],commandDisplay:"true",
        cwd:dir,logPath:path.join(dir,"task.log"),resultPath:path.join(dir,"task.result")});
      store.markTaskStarted({id:taskId,pid:process.pid});
      store.markTaskStartNotified(taskId);
      store.markTaskFinished({id:taskId,status:"succeeded",exitCode:0});
      store.close();store=undefined;
      const child=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",[
        'import fs from "node:fs";',
        'import {SqliteStore} from "./src/storage/sqlite.ts";',
        'const [db,marker,queueJson,taskJson,taskId,accepted]=process.argv.slice(1);',
        'const queue=JSON.parse(queueJson),task=JSON.parse(taskJson);',
        'const scope={workspaceId:queue.workspaceId,conversationId:queue.conversationId};',
        'const store=new SqliteStore(db);',
        'const item=store.conversationQueue.get(scope,queue.itemId);',
        'if(!store.conversationQueue.claim(scope,item.id,item.revision))throw Error("queue claim");',
        'const identity={...scope,actorId:item.actorId,requestId:"queue:"+item.id};',
        'store.conversations.reserveSend({...identity,requestHash:"queued",input:item.input});',
        'if(!store.claimTaskFinishNotification({id:taskId,token:"sending:fixture"}))throw Error("task claim");',
        'store.conversations.reserveSend({...task,requestHash:"task",input:{text:"result",fileRefs:[],artifactIds:[]}});',
        // This marker simulates an external acceptance, independently of DB acknowledgement.
        'fs.writeFileSync(marker,"accepted once");',
        'if(accepted==="true")store.conversations.acceptedSend({...identity,origin:"human",inputKey:identity.requestId,text:"queued",backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});',
        'process.kill(process.pid,"SIGKILL");'
      ].join("\n"),db,marker,JSON.stringify({...scope,itemId:item.id}),JSON.stringify(taskIdentity),taskId,String(accepted)],{
        cwd:process.cwd(),encoding:"utf8",timeout:15000
      });
      expect(child.error).toBeUndefined();
      expect(child.signal,child.stderr).toBe("SIGKILL");
      expect(fs.readFileSync(marker,"utf8")).toBe("accepted once");
      store=new SqliteStore(db);
      store.conversations.markStaleReservationsUncertain(ws);
      store.conversationQueue.recover(ws);
      expect(store.conversationQueue.get(scope,item.id)?.status).toBe(accepted?"accepted":"uncertain");
      expect(store.conversations.getSendRequest(taskIdentity)).toMatchObject({status:"uncertain",generation:0});
      expect(store.conversations.requiresRecovery(ws,id)).toBe(true);
      expect(store.getTask(taskId)?.notifiedFinishedAt).toBeUndefined();
      expect(store.conversations.listMessages(ws,id,10).filter(message=>message.text==="queued")).toHaveLength(1);
      store.conversationQueue.recover(ws);
      expect(store.conversationQueue.get(scope,item.id)?.status).toBe(accepted?"accepted":"uncertain");
      expect(store.conversations.listMessages(ws,id,10).filter(message=>message.text==="queued")).toHaveLength(1);
    }finally{store?.close();fs.rmSync(dir,{recursive:true,force:true});}
  },30000);
});
