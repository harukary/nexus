import { BACKEND_DISPLAY_ORDER, type BackendKind, type BackendUsageSummary, type UsageWindow } from "@nexus/client/types";

export type UsageGroup = { id?: string; name: string; fiveHour: UsageWindow | null; weekly: UsageWindow | null; other: UsageWindow[] };

/** Keep backend-provided quota groups separate and never infer a missing quota. */
export function groupUsageWindows(backend: BackendKind, windows: readonly UsageWindow[]): UsageGroup[] {
  const groups = new Map<string, UsageGroup>();
  const get = (name: string, id?: string | null) => {
    const key = JSON.stringify([id ? "id" : "name", id ?? name]);
    let group = groups.get(key);
    if (!group) {
      group = { ...(id ? { id } : {}), name, fiveHour: null, weekly: null, other: [] };
      groups.set(key, group);
    }
    return group;
  };
  for (const w of windows) {
    const label = w.label.trim();
    const match = /(?:^|\s)(5\s*h(?:ours?)?|300\s*m(?:in)?|7\s*d(?:ays?)?|168\s*h|week(?:ly)?)$/i.exec(label);
    const claudeSession = backend === "claude" && /^session$/i.test(label);
    const name = w.quotaGroupLabel ?? (claudeSession ? "" : match ? label.slice(0, match.index).trim() : "");
    const group = get(name, w.quotaGroupId);
    const period = w.durationMinutes === 300 ? "fiveHour" : w.durationMinutes === 10080 ? "weekly"
      : w.durationMinutes != null ? null
      : claudeSession || /^5\s*h|^300/i.test(match?.[1] ?? "") ? "fiveHour"
      : match ? "weekly" : null;
    if (!period) { group.other.push(w); continue; }
    if (group[period]) group.other.push(w);
    else group[period] = w;
  }
  return groups.size ? [...groups.values()] : [get("")];
}

type HostUsage = {hostId:string;hostName:string;entries:BackendUsageSummary[];stale:boolean};
export type UsageRow={key:string;backend:BackendKind;hostNames:string[];group:UsageGroup;fetchedAt:string|null;stale:boolean;available:boolean;unavailable:boolean;accountScoped:boolean};
/** The server's same-account fallback is bounded to 15 minutes. */
function validLastKnown(accountScoped:boolean,fetchedAt:string|null,now:number):boolean{
  const at=Date.parse(fetchedAt??"");
  return accountScoped&&Number.isFinite(at)&&now-at>=0&&now-at<15*60_000;
}
const maskWindow=(window:UsageWindow):UsageWindow=>({...window,usedPercent:null,resetsAt:null,resetsText:undefined});

export function usageEntryForDisplay(entry:BackendUsageSummary|undefined,now:number):BackendUsageSummary|undefined{
  if(!entry)return undefined;
  if(!entry.available)return entry.windows.length?{...entry,windows:[]}:entry;
  if(!entry.error||validLastKnown(Boolean(entry.accountScopeId),entry.fetchedAt,now))return entry;
  return {...entry,available:false,windows:entry.windows.map(maskWindow)};
}

export function usageRowForDisplay(row:UsageRow,now:number):UsageRow{
  if(!row.stale||!row.available||validLastKnown(row.accountScoped,row.fetchedAt,now))return row;
  const {fiveHour,weekly,other}=row.group;
  return {...row,available:false,unavailable:true,group:{...row.group,fiveHour:fiveHour&&maskWindow(fiveHour),weekly:weekly&&maskWindow(weekly),other:other.map(maskWindow)}};
}
/** Combine only provider-confirmed equal scopes, with no arithmetic on percentages. */
export function aggregateUsageRows(hosts:HostUsage[]):UsageRow[]{
  const rows=new Map<string,UsageRow>();
  for(const backend of BACKEND_DISPLAY_ORDER){
    for(const host of hosts){
      const entry=host.entries.find(e=>e.backend===backend);
      for(const group of groupUsageWindows(backend,entry?.available?entry.windows:[])){
        const scope=entry?.accountScopeId;
        // A missing/failed identity must stay host-local. Include the quota-group label.
        const key=JSON.stringify([backend,scope?"account":"host",scope??host.hostId,group.id??group.name]);
        const previous=rows.get(key);
        const row:UsageRow={key,backend,hostNames:[host.hostName],group,fetchedAt:entry?.fetchedAt??null,stale:host.stale||Boolean(entry?.error&&entry.available),available:entry?.available??false,unavailable:Boolean(entry&&!entry.available),accountScoped:Boolean(scope)};
        if(!previous){rows.set(key,row);continue;}
        const names=[...new Set([...previous.hostNames,host.hostName])];
        const rank=(x:UsageRow)=>[x.available&&!x.stale?2:x.available?1:0,Date.parse(x.fetchedAt??"")||0];
        const a=rank(row),b=rank(previous);
        const newest=a[0]>b[0]||(a[0]===b[0]&&a[1]>b[1])?row:previous;
        rows.set(key,{...newest,hostNames:names});
      }
    }
  }
  return [...rows.values()];
}

/** Presentation grouping only: each row retains its original account and quota scope. */
export function groupUsageRowsByProvider(rows: readonly UsageRow[]) {
  return BACKEND_DISPLAY_ORDER.flatMap(backend => {
    const providerRows = rows.filter(row => row.backend === backend);
    return providerRows.length ? [{ backend, rows: providerRows }] : [];
  });
}
