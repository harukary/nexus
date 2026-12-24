/** A side question reads the conversation so far, answers once and is never recorded in it. */
export function sideQuestionPrompt(question:string):string{
  return [
    "The user is asking a quick side question about the conversation so far.",
    "Answer directly and concisely in markdown from what you already know.",
    "Do not call any tools and do not take any actions.",
    "",
    question
  ].join("\n");
}
export const SIDE_QUESTION_TIMEOUT_MS=120_000;
