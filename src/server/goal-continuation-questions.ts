import type { QuestionRequestEvent } from "../backends/appserver/client.js";
import type { ConversationRepository } from "../storage/conversation-repository.js";

export async function answerGoalContinuationQuestion(input: {
  progress: Pick<ConversationRepository, "getQuestionProgress" | "claimQuestionReply" | "finishQuestionReply">;
  workspaceId: string;
  conversationId: string;
  requestId: string;
  answers: string[][];
  reply: () => Promise<boolean>;
}): Promise<boolean> {
  const {progress, workspaceId, conversationId, requestId, answers} = input;
  const identity = {workspaceId, conversationId, requestId};
  const current = progress.getQuestionProgress(workspaceId, conversationId, requestId);
  if (!current || current.status !== "open") return false;
  progress.claimQuestionReply({...identity, expectedRevision: current.revision, answers});
  try {
    if (!await input.reply()) throw new Error("backend_question_resolution_unconfirmed");
    progress.finishQuestionReply({...identity, status: "resolved"});
    return true;
  } catch (error) {
    const settled=progress.getQuestionProgress(workspaceId,conversationId,requestId);
    if(settled?.status==="resolved"&&JSON.stringify(settled.answers)===JSON.stringify(answers))return true;
    try { progress.finishQuestionReply({...identity, status: "uncertain"}); }
    catch { /* Startup recovery will retain an interrupted forwarding claim. */ }
    throw error;
  }
}

export function normalizeQuestionText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[?？!！。．,，.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isGoalContinuationQuestion(event: QuestionRequestEvent): boolean {
  const firstPrompt = event.prompts[0];
  if (event.prompts.length !== 1 || !firstPrompt) {
    return false;
  }
  // Only recognize the continuation question itself. An option named "Proceed"
  // must never turn an arbitrary operation approval into permission to continue.
  const question = normalizeQuestionText(firstPrompt.question);
  if (!/^(?:(?:should i|shall i|do you want me to|would you like me to|want me to) (?:continue|keep going)|(?:do you |would you )?want to continue|continue|keep going|続けますか|続行しますか|このまま続けますか|作業を続けますか)$/.test(question)) return false;
  if (firstPrompt.header && !/^(?:continue|continuation|next steps?|続行|継続|続ける)$/.test(normalizeQuestionText(firstPrompt.header))) return false;
  return firstPrompt.options.every((option) =>
    /^(?:continue|proceed|keep going|yes|no|not yet|stop|stop here|wrap up|続ける|続行|はい|いいえ|ここで止める|終了)$/.test(normalizeQuestionText(option.label)) &&
    (!option.description || /^(?:continue(?: working)?|keep going|stop(?: here)?|wrap up|作業を続ける|続行する|ここで止める|終了する)$/.test(normalizeQuestionText(option.description)))
  );
}

export function buildGoalContinuationQuestionAnswer(event: QuestionRequestEvent): string[][] | null {
  if (!isGoalContinuationQuestion(event)) return null;
  const firstPrompt = event.prompts[0];
  if (event.prompts.length !== 1 || !firstPrompt) {
    return null;
  }
  const preferred = firstPrompt.options.find((option) => {
    const label = normalizeQuestionText(option.label);
    return /^(?:continue|proceed|keep going|yes|続ける|続行|はい)$/.test(label);
  });
  if (preferred) {
    return [[preferred.label]];
  }
  if (firstPrompt.custom === true) {
    return [
      [
        "Continue autonomously under the active nexus goal. Do not ask whether to continue; only ask for real blockers."
      ]
    ];
  }
  return null;
}
