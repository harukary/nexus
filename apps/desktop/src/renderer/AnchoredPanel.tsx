import {useLayoutEffect,useRef,type ReactNode} from "react";
export function AnchoredPanel({children,close,label,className="",busy=false}:{children:ReactNode;close:()=>void;label:string;className?:string;busy?:boolean}){
 const ref=useRef<HTMLDivElement>(null);
 const callback=useRef({close,busy});callback.current={close,busy};
 useLayoutEffect(()=>{
  const panel=ref.current,anchor=panel?.parentElement;
  if(!panel||!anchor)return;
  const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
  const place=()=>{
    const a=anchor.getBoundingClientRect(),r=panel.getBoundingClientRect();
    const composer=anchor.closest(".composer")?.getBoundingClientRect(),edge=composer?composer.top:a.top;
    const preferAbove=!!composer||panel.classList.contains("above"),above=edge-8,below=window.innerHeight-a.bottom-8;
    const upward=preferAbove?above>=Math.min(r.height,below):below<r.height&&above>below;
    panel.style.maxHeight=Math.max(80,Math.min(window.innerHeight-16,upward?above:below))+"px";
    const height=panel.getBoundingClientRect().height;
    const left=panel.classList.contains("settings-picker")?a.left:a.right-r.width;
    panel.style.left=Math.max(8,Math.min(left,window.innerWidth-r.width-8))+"px";
    panel.style.top=Math.max(8,Math.min(upward?edge-height-6:a.bottom+6,window.innerHeight-height-8))+"px";
  };
  // Chromium top layer keeps menus above pane clipping without a second
  // workspace or a renderer-to-main native menu channel.
  panel.showPopover();place();
  const observer=new ResizeObserver(place);observer.observe(anchor);observer.observe(panel);
  const first=panel.querySelector<HTMLElement>("button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)")??panel;
  first.focus({preventScroll:true});
  const pointer=(e:PointerEvent)=>{if(!callback.current.busy&&e.target instanceof Node&&!anchor.contains(e.target))callback.current.close();};
  const key=(e:KeyboardEvent)=>{
    if(e.key==="Escape"&&!callback.current.busy){e.preventDefault();e.stopPropagation();callback.current.close();return;}
    if(panel.classList.contains("action-menu")&&panel.contains(document.activeElement)&&["ArrowUp","ArrowDown","Home","End"].includes(e.key)){
      const items=[...panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];if(!items.length)return;
      const i=items.indexOf(document.activeElement as HTMLButtonElement);
      const next=e.key==="Home"?0:e.key==="End"?items.length-1:(i+(e.key==="ArrowDown"?1:-1)+items.length)%items.length;
      e.preventDefault();items[next]?.focus();
    }
  };
  document.addEventListener("pointerdown",pointer);document.addEventListener("keydown",key);window.addEventListener("resize",place);window.addEventListener("scroll",place,true);
  return ()=>{
    observer.disconnect();document.removeEventListener("pointerdown",pointer);document.removeEventListener("keydown",key);window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);
    const restore=panel.contains(document.activeElement)||document.activeElement===document.body;
    if(panel.matches(":popover-open"))panel.hidePopover();
    if(restore&&previous?.isConnected)previous.focus({preventScroll:true});
  };
 },[]);
 return <div className={"anchored-panel "+className} ref={ref} popover="manual" tabIndex={-1} role="dialog" aria-label={label}>{children}</div>;
}
