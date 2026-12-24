import { useRef, type KeyboardEvent, type PointerEvent } from "react";

export const initialPaneWidths={sidebar:260,inspector:360};
/** Only the space left by the center panes really limits the inspector. */
export const MAX_INSPECTOR_WIDTH=1600;
export function paneWidths(viewport:number,sidebar:boolean,inspector:boolean,preferred:typeof initialPaneWidths){
  const available=Math.max(0,viewport-440-(sidebar?6:0)-(inspector?6:0));
  const left=sidebar?Math.min(440,Math.max(200,Math.min(preferred.sidebar,available-(inspector?240:0)))):0;
  const right=inspector?Math.min(MAX_INSPECTOR_WIDTH,Math.max(240,Math.min(preferred.inspector,available-left))):0;
  return {sidebar:left,inspector:right};
}
export function readPanePreferences(){
  try{
    const raw=JSON.parse(localStorage.getItem("nexus.desktop.panes")??"null");
    if(raw&&Number.isFinite(raw.sidebar)&&Number.isFinite(raw.inspector))return {sidebar:Math.min(440,Math.max(200,raw.sidebar)),inspector:Math.min(MAX_INSPECTOR_WIDTH,Math.max(240,raw.inspector))};
  }catch{/* local preference unavailable */}
  return initialPaneWidths;
}
export function PaneResize({side,width,max,resize}:{side:"sidebar"|"inspector";width:number;max:number;resize:(value:number)=>void}){
  const drag=useRef<{x:number;width:number}|null>(null);
  const min=side==="sidebar"?200:240;
  const set=(value:number)=>resize(Math.round(Math.max(min,Math.min(max,value))));
  const start=(event:PointerEvent<HTMLDivElement>)=>{
    if(event.button!==0)return;
    event.preventDefault();
    drag.current={x:event.clientX,width};
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
  };
  const move=(event:PointerEvent<HTMLDivElement>)=>{
    const current=drag.current;
    if(current)set(current.width+(event.clientX-current.x)*(side==="sidebar"?1:-1));
  };
  const key=(event:KeyboardEvent<HTMLDivElement>)=>{
    if(event.key==="Home")set(min);
    else if(event.key==="End")set(max);
    else if(event.key==="ArrowLeft"||event.key==="ArrowRight")set(width+(event.key==="ArrowRight"?1:-1)*(side==="sidebar"?1:-1)*16);
    else return;
    event.preventDefault();
  };
  return <div className="pane-resize" role="separator" tabIndex={0} aria-label={"Resize "+side} aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={start} onPointerMove={move} onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}} onLostPointerCapture={()=>{drag.current=null;}} onKeyDown={key} onDoubleClick={()=>set(initialPaneWidths[side])}/>;
}
