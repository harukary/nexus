import { getNestedRecord, pickString } from "../../core/payload.js";
import { CheckpointClock } from "../../stream/checkpoint.js";

type Draft = {threadId: string; turnId: string; itemId: string; text: string; published: string; clock: CheckpointClock};
type Emit = (method: string, payload: Record<string, unknown>) => void;

/** Turn-scoped Codex text deltas become cumulative assistant checkpoints. */
export class CodexAssistantStream {
  private readonly drafts = new Map<string, Draft>();

  private publish(draft: Draft, emit: Emit): void {
    if (draft.text === draft.published) return;
    emit("item/updated", {threadId:draft.threadId,turnId:draft.turnId,
      item:{type:"agentMessage",id:draft.itemId,text:draft.text}});
    draft.published = draft.text;
  }

  observe(method: string, params: unknown, emit: Emit): void {
    if (!params || typeof params !== "object" || Array.isArray(params)) return;
    const payload = params as Record<string,unknown>;
    const threadId = pickString(payload,["threadId","thread_id"]);
    const turnId = pickString(payload,["turnId","turn_id"]) ?? pickString(getNestedRecord(payload,"turn"),["id"]);
    if (!threadId || !turnId) return;
    const item = getNestedRecord(payload,"item");
    const itemId = pickString(payload,["itemId"]) ?? pickString(item,["id"]);
    if (method === "item/agentMessage/delta" && itemId && typeof payload.delta === "string" && payload.delta) {
      const key = JSON.stringify([threadId,turnId,itemId]);
      const draft = this.drafts.get(key) ?? {threadId,turnId,itemId,text:"",published:"",clock:new CheckpointClock()};
      draft.text += payload.delta;
      this.drafts.set(key,draft);
      if (draft.text.trim() && draft.clock.take(undefined, () => {
        if (this.drafts.get(key) === draft) this.publish(draft, emit);
      })) this.publish(draft,emit);
    } else if (method === "item/completed" && itemId && item?.type === "agentMessage") {
      const key = JSON.stringify([threadId,turnId,itemId]);
      // Native final text supersedes the checkpoint. Do not lose an incomplete item if
      // the completion notification contains no assistant text/content at all.
      const draft = this.drafts.get(key);
      if (draft) {
        draft.clock.cancel();
        if (!(typeof item.text === "string" && item.text.trim()) &&
            !(Array.isArray(item.content) && item.content.length)) this.publish(draft,emit);
        this.drafts.delete(key);
      }
    } else if (["turn/completed","turn/failed","codex/event/task_complete","codex/event/turn_aborted"].includes(method)) {
      this.flush(emit,threadId,turnId);
    }
  }

  flush(emit: Emit, threadId?: string, turnId?: string): void {
    for (const [key,draft] of this.drafts) {
      if ((threadId !== undefined && draft.threadId !== threadId) || (turnId !== undefined && draft.turnId !== turnId)) continue;
      draft.clock.cancel();
      this.publish(draft,emit);
      this.drafts.delete(key);
    }
  }

  dispose(): void {
    for (const draft of this.drafts.values()) draft.clock.cancel();
    this.drafts.clear();
  }
}
