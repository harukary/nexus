import type { UsageWindow } from "./types";

export function remainingPercent(window: UsageWindow|null):number|null {
  const used=window?.usedPercent;
  if(used===null||used===undefined||!Number.isFinite(used)||used<0||used>100)return null;
  return 100-used;
}
export function resetTimestamp(window:UsageWindow|null):number|null {
  const value=window?.resetsAt;
  if(!value||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value))return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)?ms:null;
}
function dayStart(now:number,offset:number):Date {
  const d=new Date(now);d.setHours(0,0,0,0);d.setDate(d.getDate()+offset);return d;
}
// Today plus seven local calendar days includes any reset within a rolling week,
// even when the next reset falls on the same weekday next week.
export function calendarDays(now:number):Date[] {return Array.from({length:8},(_,i)=>dayStart(now,i));}
export function resetCalendarPosition(reset:number|null,now:number):number|null {
  if(reset===null||reset<=now)return null;
  const days=calendarDays(now);
  for(let i=0;i<days.length;i++){
    const start=days[i]!.getTime(),end=dayStart(now,i+1).getTime();
    if(reset>=start&&reset<end)return (i+(reset-start)/(end-start))/days.length*100;
  }
  return null;
}
export function countdown(reset:number|null,now:number):string|null {
  if(reset===null)return null;
  if(reset<=now)return "Reset due";
  const min=Math.ceil((reset-now)/60_000);
  const days=Math.floor(min/1440),hours=Math.floor(min%1440/60),minutes=min%60;
  if(days)return "in "+days+"d"+(hours?" "+hours+"h":"");
  if(hours)return "in "+hours+"h"+(minutes?" "+minutes+"m":"");
  return "in "+min+"m";
}
export function resetLabel(window:UsageWindow|null,now:number):string {
  const ms=resetTimestamp(window);
  if(ms===null)return window?.resetsText??window?.resetsAt??"Reset unknown";
  const date=new Date(ms);
  const clock=date.toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit",hour12:false});
  if(ms>=dayStart(now,0).getTime()&&ms<dayStart(now,1).getTime())return "Today "+clock;
  if(ms>=dayStart(now,1).getTime()&&ms<dayStart(now,2).getTime())return "Tomorrow "+clock;
  return date.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"})+" · "+clock;
}
