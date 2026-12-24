import {X} from "lucide-react";
import {sideQuestionFailure,type SideQuestion} from "@nexus/client/sideQuestion";
import {Message,CopyText} from "./Markdown";

/** Sits above the composer without taking focus, so the running turn and the draft stay usable. */
export function SideQuestionCard({item,close,retry,fork}:{item:SideQuestion;close:()=>void;retry:()=>void;fork?:()=>void}){
  return <section className="side-question" aria-label="Side question" onKeyDown={e=>{if(e.key==="Escape"){e.preventDefault();close();}}}>
    <header>
      <strong>/btw</strong><span title={item.question}>{item.question}</span>
      <button className="icon-button" aria-label={item.status==="asking"?"Cancel side question":"Close side question"} onClick={close}><X size={16}/></button>
    </header>
    <div className="side-question-body" aria-live="polite" tabIndex={0}>
      {item.status==="asking"?<p className="meta">Answering…</p>:item.status==="failed"?<p role="alert">{sideQuestionFailure(item.error)}</p>:<Message text={item.answer}/>}
    </div>
    {item.status!=="asking"&&<footer>
      <span className="meta">Not saved to this thread</span>
      {item.status==="failed"?<button onClick={retry}>Retry</button>:<CopyText text={item.answer}/>}
      {fork&&<button onClick={fork}>Continue in a branch</button>}
    </footer>}
  </section>;
}
