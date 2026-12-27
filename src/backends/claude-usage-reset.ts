// Claude's CLI reports reset times in local calendar wording, rather than epoch time.
// Only normalize forms with a known zone and an unambiguous date within the quota window.
const MONTHS=["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
const DAY=86_400_000;
type Parts={year:number;month:number;day:number;hour:number;minute:number;second:number};
function parts(formatter:Intl.DateTimeFormat, value:number):Parts {
  const result=Object.fromEntries(formatter.formatToParts(value).filter(p=>p.type!=="literal").map(p=>[p.type,Number(p.value)]));
  return {year:result.year!,month:result.month!,day:result.day!,hour:result.hour!,minute:result.minute!,second:result.second!};
}
function utc(p:Parts):number {return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second);}
export function normalizeClaudeReset(value:string|null, fetchedAtMs:number, window:"session"|"week"):string|null {
  if(!value||!Number.isFinite(fetchedAtMs))return null;
  const match=/^(?:([A-Za-z]{3})\s+(\d{1,2})(?:,\s*(\d{4}))?\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s+\(([A-Za-z0-9_+\-/]+)\)$/i.exec(value.trim());
  if(!match)return null;
  const hour=Number(match[4]),minute=Number(match[5]??0);
  if(hour<1||hour>12||minute>59||(!match[1]&&window==="week"))return null;
  try {
    const formatter=new Intl.DateTimeFormat("en-US",{timeZone:match[7],year:"numeric",month:"numeric",day:"numeric",hour:"numeric",minute:"numeric",second:"numeric",hourCycle:"h23"});
    const today=parts(formatter,fetchedAtMs);
    const month=match[1]?MONTHS.indexOf(match[1].toLowerCase())+1:today.month;
    const day=match[2]?Number(match[2]):today.day;
    const explicitYear=match[3]?Number(match[3]):null;
    if(!month||day<1||day>31)return null;
    const time={hour:hour%12+(match[6]!.toLowerCase()==="pm"?12:0),minute,second:0};
    const dates:Parts[]=explicitYear!==null?[{year:explicitYear,month,day,...time}]:
      match[1]?[today.year,today.year+1].map(year=>({year,month,day,...time})):
      [0,1].map(offset=>{const d=new Date(Date.UTC(today.year,today.month-1,today.day+offset));return {year:d.getUTCFullYear(),month:d.getUTCMonth()+1,day:d.getUTCDate(),...time};});
    const valid=new Set<number>();
    const limit=fetchedAtMs+(window==="session"?5*3600_000:7*DAY)+60_000;
    for(const date of dates){
      const wall=utc(date);
      // Offsets on both sides of a DST transition cover repeated/nonexistent local times.
      const offsets=new Set([wall-DAY,wall,wall+DAY].map(sample=>utc(parts(formatter,sample))-sample));
      for(const offset of offsets){
        const candidate=wall-offset;
        if(utc(parts(formatter,candidate))!==wall)continue;
        const p=parts(formatter,candidate);
        if(p.year!==date.year||p.month!==date.month||p.day!==date.day)continue;
        if(candidate>=fetchedAtMs-60_000&&candidate<=limit)valid.add(candidate);
      }
    }
    return valid.size===1?new Date([...valid][0]!).toISOString():null;
  } catch {return null;}
}
