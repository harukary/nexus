import { describe, expect, it, vi } from "vitest";
import { CheckpointClock } from "../../src/stream/checkpoint.js";
import { CodexAssistantStream } from "../../src/backends/codex/assistant-stream.js";
import { ConversationEventProjector } from "../../src/conversations/events.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

describe("assistant checkpoint cadence", () => {
  it("allows one ordinary checkpoint per item per 300 ms", () => {
    const clock = new CheckpointClock();
    const published = Array.from({length:1000},(_,i)=>i).filter(i=>clock.take(i));
    expect(published).toEqual([0,300,600,900]);
  });

  it("reduces native Codex deltas to bounded durable snapshots and flushes the complete partial answer before interruption", () => {
    let time=0;
    const now=vi.spyOn(performance,"now").mockImplementation(()=>time);
    const store = new SqliteStore(":memory:");
    try {
      applyTestMigrations(store);
      const repo=store.conversations;
      const id={workspaceId:"default",conversationId:"thread",actorId:"operator",requestId:"input"};
      repo.reserveSend({...id,requestHash:"hash"});
      repo.acceptedSend({...id,origin:"human",inputKey:"input",text:"Question",backendKind:"codex",backendSessionId:"native",turnId:"turn",mode:"start"});
      const projector=new ConversationEventProjector(store,"default",process.cwd());
      const stream=new CodexAssistantStream();
      const native={threadId:"native",turnId:"turn",itemId:"answer"};
      const emit=(method:string,payload:Record<string,unknown>)=>projector.onBackendEvent({
        backend:"codex",method,payloadJson:JSON.stringify(payload)
      });
      const before=repo.latestSeq("default","thread");
      for (let i=0;i<1000;i++) {
        time=i;
        stream.observe("item/agentMessage/delta",{...native,delta:"x"},emit);
      }
      expect(repo.latestSeq("default","thread")-before).toBe(4);
      const terminal={threadId:"native",turnId:"turn",turn:{id:"turn",status:"interrupted"}};
      stream.observe("turn/completed",terminal,emit);
      expect(repo.listMessages("default","thread",10).at(-1)).toMatchObject({text:"x".repeat(1000),phase:"streaming"});
      emit("turn/completed",terminal);
      expect(repo.listMessages("default","thread",10).at(-1)).toMatchObject({text:"x".repeat(1000),phase:"partial",committedSeq:expect.any(Number)});
      expect(repo.findTurn("default","codex","native","turn")?.status).toBe("interrupted");
      expect(repo.latestSeq("default","thread")-before).toBe(7);
    } finally {now.mockRestore();store.close();}
  });

  it("does not flush a checkpoint after its authoritative completion or across unrelated turns", () => {
    const stream=new CodexAssistantStream();
    const emit=vi.fn();
    const native={threadId:"session",turnId:"turn",itemId:"a"};
    stream.observe("item/agentMessage/delta",{...native,delta:"draft"},emit);
    stream.observe("item/agentMessage/delta",{...native,turnId:"other",delta:"other draft"},emit);
    stream.observe("item/completed",{...native,item:{id:"a",type:"agentMessage",text:"final"}},emit);
    stream.observe("turn/completed",{threadId:"session",turnId:"turn"},emit);
    expect(emit).toHaveBeenCalledTimes(2);
    stream.flush(emit);
    expect(emit).toHaveBeenCalledTimes(2);
  });
});
