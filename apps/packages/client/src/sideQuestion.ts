/** A side question lives only in the client: it is never part of the Thread or its drafts. */
export type SideQuestion={id:string;threadId:string;question:string}&(
  {status:"asking"}|{status:"answered";answer:string}|{status:"failed";error:string});

export function sideQuestionFailure(message:string,japanese=false):string{
  const known:Record<string,[string,string]>={
    side_question_no_session:["このThreadにはまだ質問できる会話がありません。","There is no conversation to ask about yet."],
    side_question_not_supported:["このバックエンドは横の質問に対応していません。","This backend does not support side questions."],
    side_question_timeout:["回答が時間内に返りませんでした。","The answer did not arrive in time."]
  };
  const text=Object.entries(known).find(([code])=>message.includes(code))?.[1];
  return text?text[japanese?0:1]:japanese?"回答を取得できませんでした。":"Could not get an answer.";
}
