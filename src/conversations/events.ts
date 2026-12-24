import { createHash } from "node:crypto";
import type { AgentBackendPort, BackendKind, BackendQuestionPrompt, BackendInteractionReceipt } from "../backends/port.js";
import { decodeBackendEvent, type BackendEvent, type RawBackendEvent } from "../backends/events.js";
import type { SqliteStore } from "../storage/sqlite.js";

export class ConversationEventProjector {
  private readonly waiting = new Map<string, BackendEvent[]>();
  private readonly waitingQuestions = new Map<string, Array<{workspaceId: string; requestId: string; threadId: string; prompts: BackendQuestionPrompt[]; backendKind?: BackendKind}>>();

  constructor(
    private readonly store: SqliteStore,
    private readonly workspaceId: string,
    private readonly resolutionRoot: string,
    private readonly notify?: () => void
  ) {}

  private queueKey(backend: BackendKind, sessionId: string): string {
    return backend + ":" + sessionId;
  }

  onAccepted(input: {backend: BackendKind; threadId: string; turnId?: string}): void {
    const key = this.queueKey(input.backend, input.threadId);
    const events = this.waiting.get(key) ?? [];
    this.waiting.delete(key);
    for (const event of events) this.project(event);
    const questions = this.waitingQuestions.get(key) ?? [];
    this.waitingQuestions.delete(key);
    for (const question of questions) this.onQuestionRequested(question);
    if (input.turnId) this.recoverSession(input.backend, input.threadId, input.turnId);
    this.notify?.();
  }

  recoverPending(): void {
    for (const turn of this.store.conversations.listUnsettledTurns(this.workspaceId, 10000)) {
      this.recoverSession(turn.backendKind,turn.backendSessionId,turn.turnId);
    }
  }

  async reconcileRunningTurns(agent: Pick<AgentBackendPort,"observeTurn">): Promise<void> {
    if (!agent.observeTurn) return;
    for (const turn of this.store.conversations.listUnsettledTurns(this.workspaceId,10000)) {
      try {
        const repo=this.store.conversations;
        const seq=repo.latestSeq(this.workspaceId,turn.conversationId);
        const observed = await agent.observeTurn({threadId:turn.backendSessionId,turnId:turn.turnId,workspaceId:this.workspaceId,backend:turn.backendKind});
        // A negative observation taken during another update must not erase newer evidence.
        if (observed==="unknown" && repo.latestSeq(this.workspaceId,turn.conversationId)!==seq) continue;
        repo.markTurn({
          workspaceId:this.workspaceId,backendKind:turn.backendKind,
          backendSessionId:turn.backendSessionId,turnId:turn.turnId,status:observed,observedStart:observed==="running"
        });
        this.notify?.();
      } catch {
        // A failed probe is not evidence of a change in execution state.
      }
    }
  }

  private recoverSession(backend: BackendKind, threadId: string, turnId: string): void {
    const recent = this.store.listBackendEventsForTurn({backend,workspaceId:this.workspaceId,threadId,turnId,limit:200});
    // Recovery is only a bootstrap for missing metadata. A retained diagnostic suffix is not
    // proof that it contains a newer measurement than the durable checkpoint.
    const turn=this.store.conversations.findTurn(this.workspaceId,backend,threadId,turnId);
    const recoverMetadata=!turn?.metadata;
    for (const raw of recent.reverse()) {
      const event=decodeBackendEvent({backend,...raw},this.resolutionRoot);
      if (!event) continue;
      // A historical start cannot prove that a previously lost turn is live again.
      if (turn?.status==="unknown" && event.lifecycle==="running") {
        delete event.lifecycle;
      }
      this.project(event,recoverMetadata);
    }
  }

  onQuestionRequested(input: {workspaceId: string; requestId: string; threadId: string; prompts: BackendQuestionPrompt[]; backendKind?: BackendKind}): void {
    if (input.workspaceId !== this.workspaceId) return;
    const backend = input.backendKind ?? "opencode";
    const current = this.store.conversations.resolveByBackendSession(input.workspaceId, backend, input.threadId);
    if (!current) {
      const key = this.queueKey(backend, input.threadId);
      const pending = this.waitingQuestions.get(key) ?? [];
      if (!this.waitingQuestions.has(key) && this.waitingQuestions.size >= 100) {
        const oldest=this.waitingQuestions.keys().next().value;
        if (oldest) this.waitingQuestions.delete(oldest);
      }
      if (pending.length < 50) {
        pending.push(input);
        this.waitingQuestions.set(key, pending);
      }
      return;
    }
    this.store.conversations.ensureQuestion({
      workspaceId: input.workspaceId, conversationId: current.conversationId,
      requestId: input.requestId, backendKind: backend,
      backendSessionId: input.threadId, prompts: input.prompts
    });
    this.notify?.();
  }

  onInteractionReceipt(receipt:BackendInteractionReceipt):boolean {
    if(receipt.workspaceId!==this.workspaceId)return false;
    const changed=receipt.kind==="question"
      ?this.store.conversations.confirmQuestionReceipt(receipt)
      :this.store.confirmApprovalReceipt(receipt);
    if(changed){
      if(receipt.kind==="approval")this.store.addEventLog({workspaceId:this.workspaceId,source:"system",
        eventType:receipt.decision==="accept"?"approval.accepted":"approval.declined",
        payloadJson:JSON.stringify({requestKey:receipt.requestId,source:"native_receipt"})});
      this.notify?.();
    }
    return changed;
  }

  onBackendEvent(raw: RawBackendEvent, projectMetadata = true): void {
    const event = decodeBackendEvent(raw, this.resolutionRoot);
    if (event) this.project(event, projectMetadata);
  }

  private project(event: BackendEvent, projectMetadata = true): void {
    const workspaceId = event.workspaceId ?? this.workspaceId;
    const {backend, sessionId, turnId, output, work, lifecycle, compaction, metadata, errorText} = event;
    if (workspaceId !== this.workspaceId) return;
    const repo = this.store.conversations;
    const known = repo.findTurn(workspaceId, backend, sessionId, turnId);
    if (!known) {
      const key = this.queueKey(backend, sessionId);
      const queue = this.waiting.get(key) ?? [];
      if (!this.waiting.has(key) && this.waiting.size >= 100) {
        const oldest = this.waiting.keys().next().value;
        if (oldest) this.waiting.delete(oldest);
      }
      // Early snapshots have no diagnostic replay row. Retain the latest checkpoint
      // for an item even when many chunks arrive before send acceptance.
      if (output?.phase === "streaming" && output.itemId) {
        const index = queue.findIndex(prior => prior.turnId === turnId &&
          prior.output?.phase === "streaming" && prior.output.itemId === output.itemId);
        if (index >= 0) {
          const prior = queue[index]!.output!;
          if (!(prior.text.length > output.text.length && prior.text.startsWith(output.text))) queue[index] = event;
          return;
        }
      }
      if (queue.length < 100) {
        queue.push(event);
        this.waiting.set(key, queue);
      }
      return;
    }
    if (event.conversationId && event.conversationId !== known.conversationId) return;
    const conversation = repo.get(workspaceId, known.conversationId);
    if (!conversation || conversation.generation !== known.generation) return;
    const execution = {workspaceId,conversationId:known.conversationId,generation:known.generation,
      backendKind:backend,backendSessionId:sessionId,turnId};
    if (projectMetadata && metadata) repo.recordTurnMetadata({...execution,fact:metadata});

    if (output) {
      const itemKey = ["out", backend, sessionId, turnId, output.itemId ?? "primary"].join(":");
      const {text,mediaUrls,phase} = output;
      const digest = createHash("sha256").update(JSON.stringify({text,mediaUrls,phase})).digest("hex");
      repo.upsertOutput({...execution,itemKey,...(output.itemId?{nativeItemId:output.itemId}:{}),
        text,mediaUrls,phase,sourceKey:itemKey+":"+digest});
    }
    if (work) {
      const itemKey = ["work",backend,sessionId,turnId,work.id].join(":");
      const sourceKey = itemKey+":"+createHash("sha256").update(work.phase+":"+work.text).digest("hex");
      repo.upsertOutput({...execution,itemKey,nativeItemId:work.id,kind:work.kind,phase:work.phase,text:work.text,mediaUrls:[],sourceKey});
    }
    if (compaction) {
      repo.appendEvent({workspaceId,conversationId:known.conversationId,type:"compaction."+compaction,
        payload:{turnId,backend},sourceKey:["compaction",backend,sessionId,turnId,compaction].join(":")});
    }
    if (lifecycle) {
      if (lifecycle === "failed" && errorText) {
        const itemKey = ["error",backend,sessionId,turnId].join(":");
        repo.upsertOutput({...execution,itemKey,kind:"error",phase:"final",text:errorText,mediaUrls:[],sourceKey:itemKey});
      }
      repo.markTurn({...execution,status:lifecycle,observedStart:lifecycle==="running"});
    }
    this.notify?.();
  }
}
