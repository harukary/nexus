import type { ScheduledTaskSchedule, ScheduledTaskCondition } from "./types";

export const WEEKDAYS=["Sun","Mon","Tue","Wed","Thu","Fri","Sat"] as const;
export const deviceTimeZone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC";
const pad=(value:number)=>String(value).padStart(2,"0");
export function localDateTime(ms:number):string {
  const d=new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export type ScheduleForm={
  kind:ScheduledTaskSchedule["kind"];
  dateTime:string;
  everySeconds:string;
  intervalHours:string;
  time:string;
  minute:string;
  weekday:number;
  timeZone:string;
};
export function toScheduleForm(schedule?:ScheduledTaskSchedule):ScheduleForm {
  const s=schedule??{kind:"daily",hour:9,minute:0,timeZone:deviceTimeZone()};
  return {
    kind:s.kind,dateTime:localDateTime(s.kind==="at"?s.atMs:Date.now()+3600_000),
    everySeconds:s.kind==="every"?String(s.everySec):"900",
    intervalHours:s.kind==="interval"?String(s.everySec/3600):"4",
    time:"hour" in s?`${pad(s.hour)}:${pad(s.minute)}`:"09:00",
    minute:"minute" in s?String(s.minute):"0",
    weekday:s.kind==="weekly"?s.weekday:1,
    timeZone:"timeZone" in s?s.timeZone:deviceTimeZone()
  };
}
function int(text:string,min:number,max=Number.MAX_SAFE_INTEGER):number {
  const n=Number(text);
  if(!text.trim()||!Number.isSafeInteger(n)||n<min||n>max)throw new Error(`Enter a whole number from ${min}${max===Number.MAX_SAFE_INTEGER?"":" to "+max}.`);
  return n;
}
export function fromScheduleForm(f:ScheduleForm,original?:ScheduledTaskSchedule):ScheduledTaskSchedule {
  if(f.kind==="at"){
    // Preserve exact milliseconds of an existing schedule when it has not been edited.
    if(original?.kind==="at"&&f.dateTime===localDateTime(original.atMs))return original;
    const m=/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(f.dateTime.trim());
    if(!m)throw new Error("Enter a date and time as YYYY-MM-DD HH:mm.");
    const d=new Date(Number(m[1]),Number(m[2])-1,Number(m[3]),Number(m[4]),Number(m[5]));
    if(localDateTime(d.getTime())!==f.dateTime.trim())throw new Error("Enter a valid local date and time.");
    return {kind:"at",atMs:d.getTime()};
  }
  if(f.kind==="every")return {kind:"every",everySec:int(f.everySeconds,60)};
  const timeZone=f.timeZone.trim();
  if(!timeZone)throw new Error("Enter a time zone.");
  try{new Intl.DateTimeFormat("en-US",{timeZone});}catch{throw new Error("Enter a valid IANA time zone, such as Asia/Tokyo.");}
  if(f.kind==="hourly")return {kind:"hourly",minute:int(f.minute,0,59),timeZone};
  const m=/^(\d{1,2}):(\d{2})$/.exec(f.time.trim());
  if(!m||Number(m[1])>23||Number(m[2])>59)throw new Error("Enter a valid time as HH:mm.");
  const hour=Number(m[1]),minute=Number(m[2]);
  if(f.kind==="interval"){
    const hours=int(f.intervalHours,1,24);
    if(24%hours!==0)throw new Error("The interval must divide 24 hours.");
    return {kind:"interval",everySec:hours*3600,hour,minute,timeZone};
  }
  if(f.kind==="weekly")return {kind:"weekly",weekday:f.weekday,hour,minute,timeZone};
  return {kind:"daily",hour,minute,timeZone};
}
export function scheduleLabel(s:ScheduledTaskSchedule):string {
  if(s.kind==="at")return "Once · "+localDateTime(s.atMs);
  if(s.kind==="every")return "Every "+(s.everySec%3600===0?s.everySec/3600+" hr":s.everySec%60===0?s.everySec/60+" min":s.everySec+" sec");
  if(s.kind==="hourly")return "Hourly · :"+pad(s.minute)+" · "+s.timeZone;
  const time=pad(s.hour)+":"+pad(s.minute);
  return (s.kind==="weekly"?WEEKDAYS[s.weekday]:s.kind==="interval"?"Every "+s.everySec/3600+" hr from":"Daily")+" · "+time+" · "+s.timeZone;
}
export function toCondition(kind:ScheduledTaskCondition["kind"],value:string,flags:string):ScheduledTaskCondition {
  if(kind==="command_exit_code")return {kind,exitCode:int(value,-2147483648,2147483647)};
  if(kind==="stdout_contains"){if(!value)throw new Error("Enter the expected output.");return {kind,value};}
  if(kind==="stdout_regex"){
    if(!value)throw new Error("Enter a regular expression.");
    try{new RegExp(value,flags);}catch{throw new Error("Enter a valid regular expression and flags.");}
    return {kind,pattern:value,...(flags?{flags}:{})};
  }
  return {kind};
}
export function conditionLabel(c:ScheduledTaskCondition|null):string {
  switch(c?.kind){
    case "always":return "Always";
    case "command_exit_code":return "Exit code "+c.exitCode;
    case "stdout_contains":return "Output contains "+JSON.stringify(c.value);
    case "stdout_regex":return "Output matches /"+c.pattern+"/"+(c.flags??"");
    case "stdout_changed":return "Output changed";
    default:return "Exit code 0";
  }
}
