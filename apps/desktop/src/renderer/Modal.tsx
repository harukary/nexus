import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export function Modal({title, children, close, busy=false, wide=false, size}:{title:string;children:ReactNode;close:()=>void;busy?:boolean;wide?:boolean;size?:"default"|"wide"|"xl"}) {
  const ref=useRef<HTMLDialogElement>(null),titleId=useId();
  useEffect(()=>{const node=ref.current;node?.showModal();return()=>node?.close();},[]);
  const cls=size==="xl"?"modal modal-xl":size==="wide"||wide?"modal modal-wide":"modal";
  return <dialog ref={ref} aria-labelledby={titleId} className={cls} onCancel={event=>{event.preventDefault();if(!busy)close();}}>
    <header className="modal-header"><h2 id={titleId}>{title}</h2><button className="icon-button" aria-label="Close dialog" disabled={busy} onClick={close}><X size={18}/></button></header>
    <div className="modal-body">{children}</div>
  </dialog>;
}
