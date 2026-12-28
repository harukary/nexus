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

  it("flushes trailing buffered chunks after the 300 ms interval expires", () => {
    vi.useFakeTimers();
    try {
      const clock = new CheckpointClock();
      const flushA = vi.fn();
      const flushB = vi.fn();
      expect(clock.take(performance.now(), flushA)).toBe(true);
      expect(flushA).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      expect(clock.take(performance.now(), flushA)).toBe(false);
      vi.advanceTimersByTime(50);
      expect(clock.take(performance.now(), flushB)).toBe(false);

      vi.advanceTimersByTime(199);
      expect(flushA).not.toHaveBeenCalled();
      expect(flushB).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(flushA).not.toHaveBeenCalled();
      expect(flushB).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1000);
      expect(flushB).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending trailing flush when superseded or cancelled", () => {
    vi.useFakeTimers();
    try {
      const clock = new CheckpointClock();
      const stale = vi.fn();
      expect(clock.take(performance.now(), stale)).toBe(true);
      vi.advanceTimersByTime(100);
      expect(clock.take(performance.now(), stale)).toBe(false);

      clock.cancel();
      vi.advanceTimersByTime(1000);
      expect(stale).not.toHaveBeenCalled();

      // Synchronously taking at the interval boundary clears the pending timer first.
      const fresh = new CheckpointClock();
      const dropped = vi.fn();
      expect(fresh.take(0, dropped)).toBe(true);
      expect(fresh.take(100, dropped)).toBe(false);
      expect(fresh.take(300)).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(dropped).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes trailing Codex deltas on timer and clears pending timers on completion, abort, or dispose", () => {
    vi.useFakeTimers();
    try {
      const stream = new CodexAssistantStream();
      const emit = vi.fn();
      const native = {threadId:"session",turnId:"turn",itemId:"a"};

      stream.observe("item/agentMessage/delta",{...native,delta:"Hello"},emit);
      expect(emit).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(80);
      stream.observe("item/agentMessage/delta",{...native,delta:", world"},emit);
      expect(emit).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(219);
      expect(emit).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenLastCalledWith("item/updated",{
        threadId:"session",turnId:"turn",
        item:{type:"agentMessage",id:"a",text:"Hello, world"}
      });

      // Completion cancels any trailing timer so no post-completion write occurs.
      vi.advanceTimersByTime(50);
      stream.observe("item/agentMessage/delta",{...native,delta:"!"},emit);
      expect(emit).toHaveBeenCalledTimes(2);
      stream.observe("item/completed",{...native,item:{id:"a",type:"agentMessage",text:"Hello, world!"}},emit);
      vi.advanceTimersByTime(1000);
      expect(emit).toHaveBeenCalledTimes(2);

      // Abort cancels and flushes immediately; subsequent timer advance writes nothing more.
      const native2 = {threadId:"session",turnId:"turn2",itemId:"b"};
      stream.observe("item/agentMessage/delta",{...native2,delta:"Part"},emit);
      vi.advanceTimersByTime(50);
      stream.observe("item/agentMessage/delta",{...native2,delta:"ial"},emit);
      expect(emit).toHaveBeenCalledTimes(3);
      stream.observe("codex/event/turn_aborted",{threadId:"session",turnId:"turn2"},emit);
      expect(emit).toHaveBeenCalledTimes(4);
      expect(emit).toHaveBeenLastCalledWith("item/updated",{
        threadId:"session",turnId:"turn2",
        item:{type:"agentMessage",id:"b",text:"Partial"}
      });
      vi.advanceTimersByTime(1000);
      expect(emit).toHaveBeenCalledTimes(4);

      // Dispose clears timers without emitting.
      const native3 = {threadId:"session",turnId:"turn3",itemId:"c"};
      stream.observe("item/agentMessage/delta",{...native3,delta:"First"},emit);
      vi.advanceTimersByTime(50);
      stream.observe("item/agentMessage/delta",{...native3,delta:" tail"},emit);
      expect(emit).toHaveBeenCalledTimes(5);
      stream.dispose();
      vi.advanceTimersByTime(1000);
      expect(emit).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
