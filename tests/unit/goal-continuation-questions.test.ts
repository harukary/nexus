import { expect, it, vi } from "vitest";
import type { QuestionRequestEvent } from "../../src/backends/appserver/client.js";
import { isGoalContinuationQuestion, buildGoalContinuationQuestionAnswer, answerGoalContinuationQuestion } from "../../src/server/goal-continuation-questions.js";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

function event(question: string, header = "Continue", description = ""): QuestionRequestEvent {
  return { prompts: [{ question, header, options: [{label: "Proceed", description}, {label: "Not yet", description: ""}] }] } as QuestionRequestEvent;
}

it("only auto-answers plain continuation questions", () => {
  const prompt = event("Should I continue?");
  expect(isGoalContinuationQuestion(prompt)).toBe(true);
  expect(buildGoalContinuationQuestionAnswer(prompt)).toEqual([["Proceed"]]);
});

it.each([
  event("Should I publish this site to production now?", "Publish"),
  event("Should I continue and deploy?"),
  event("Should I continue?", "Publish"),
  event("Should I continue?", "Continue", "Publish to production"),
  event("Which account should I use?", "Account")
])("does not treat operation approval as continuation", (prompt) => {
  expect(isGoalContinuationQuestion(prompt)).toBe(false);
  expect(buildGoalContinuationQuestionAnswer(prompt)).toBeNull();
});

function questionFixture() {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  const identity = {workspaceId: "default", conversationId: "conversation", requestId: "question"};
  const pending = {...identity, backendKind: "codex" as const, backendSessionId: "session",
    prompts: event("Should I continue?").prompts};
  store.conversations.ensure(identity.workspaceId, identity.conversationId);
  store.conversations.ensureQuestion(pending);
  const input = {...identity, progress: store.conversations, answers: [["Proceed"]]};
  const progress = () => store.conversations.getQuestionProgress(identity.workspaceId, identity.conversationId, identity.requestId);
  return {store, identity, pending, input, progress};
}

it("resolves the durable question after a confirmed Goal auto-answer", async () => {
  const {store, input, progress} = questionFixture();
  try {
    expect(await answerGoalContinuationQuestion({...input, reply: async () => true})).toBe(true);
    expect(progress()).toMatchObject({status: "resolved", answers: [["Proceed"]]});
  } finally { store.close(); }
});

it.each(["false", "throw"])("keeps an unconfirmed auto-answer recoverable when native reply returns %s", async (failure) => {
  const {store, input, pending, progress} = questionFixture();
  try {
    const reply = async () => { if (failure === "throw") throw new Error("transport failed"); return false; };
    await expect(answerGoalContinuationQuestion({...input, reply})).rejects.toThrow();
    expect(progress()).toMatchObject({status: "uncertain", answers: [["Proceed"]]});
    store.conversations.reopenUncertainQuestion(pending);
    expect(progress()?.status).toBe("open");
    expect(await answerGoalContinuationQuestion({...input, reply: async () => true})).toBe(true);
  } finally { store.close(); }
});

it("shares the reply claim with manual answers and duplicate auto-answer events", async () => {
  const {store, identity, input, progress} = questionFixture();
  let release!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  try {
    const reply = vi.fn(async () => pending);
    const first = answerGoalContinuationQuestion({...input, reply});
    expect(progress()?.status).toBe("forwarding");
    expect(await answerGoalContinuationQuestion({...input, reply})).toBe(false);
    expect(() => store.conversations.claimQuestionReply({...identity,
      expectedRevision: progress()!.revision, answers: [["Not yet"]]})).toThrow("question_revision_conflict");
    release(true);
    expect(await first).toBe(true);
    expect(reply).toHaveBeenCalledTimes(1);
  } finally { release(true); store.close(); }
});

it("does not auto-answer a question already claimed manually", async () => {
  const {store, identity, input, progress} = questionFixture();
  try {
    store.conversations.claimQuestionReply({...identity, expectedRevision: 0, answers: [["Not yet"]]});
    const reply = vi.fn(async () => true);
    expect(await answerGoalContinuationQuestion({...input, reply})).toBe(false);
    expect(reply).not.toHaveBeenCalled();
    expect(progress()?.answers).toEqual([["Not yet"]]);
  } finally { store.close(); }
});
