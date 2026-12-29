import {useLayoutEffect,useRef,useState,type FocusEvent} from "react";
import {Message} from "./Markdown";

/** A Bot report as Markdown, a few lines until opened. Clips by height, so syntax is never cut apart. */
export function BotReport({text}:{text:string}){
  const clip=useRef<HTMLDivElement>(null),content=useRef<HTMLDivElement>(null);
  const [expanded,setExpanded]=useState(false),[overflows,setOverflows]=useState(false);
  useLayoutEffect(()=>{
    const box=clip.current,body=content.current;
    if(expanded||!box||!body)return;
    const measure=()=>setOverflows(body.offsetHeight>box.clientHeight+1);
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(box);observer.observe(body);
    return()=>observer.disconnect();
  },[expanded,text]);
  // Keyboard focus must not land on a link that is clipped out of sight.
  const reveal=(event:FocusEvent<HTMLDivElement>)=>{
    if(event.target.getBoundingClientRect().bottom>event.currentTarget.getBoundingClientRect().bottom+1)setExpanded(true);
  };
  return <div className="bots-report">
    <div ref={clip} className={"bots-report-clip"+(expanded?" is-expanded":overflows?" is-folded":"")} onFocus={reveal}><div ref={content}><Message text={text}/></div></div>
    {(overflows||expanded)&&<button className="bots-report-more" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>{expanded?"Show less":"Read more"}</button>}
  </div>;
}
