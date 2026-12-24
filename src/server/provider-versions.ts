import type { BackendKind } from "../backends/port.js";

const SEMVER = /(?:^|\s|v)(\d+\.\d+\.\d+)(?=$|[\s(])/;
export function parseInstalledVersion(value: string | null): string | null {
  return value?.match(SEMVER)?.[1] ?? null;
}
export function compareVersions(a: string, b: string): number {
  const aa = a.split(".").map(Number), bb = b.split(".").map(Number);
  for(let i=0;i<3;i++) { const delta=(aa[i]??0)-(bb[i]??0); if(delta)return delta; }
  return 0;
}
type Release = { tag_name?: unknown; prerelease?: unknown; draft?: unknown };
const CACHE_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
export class ProviderVersions {
  private cache = new Map<string,{value:string|null;expires:number}>();
  private pending = new Map<string,Promise<string|null>>();
  constructor(private readonly request: typeof fetch = fetch) {}
  async latest(backend: BackendKind, installed: string | null): Promise<string|null> {
    const version=parseInstalledVersion(installed);
    // OpenCode maintains independent v1/v2 streams. Never advertise a downgrade.
    const major=backend==="opencode"?version?.split(".")[0]:undefined;
    if(backend==="opencode"&&!major)return null;
    const key=backend+":"+(major??"");
    const cached=this.cache.get(key);
    if(cached&&cached.expires>Date.now())return cached.value;
    const inFlight=this.pending.get(key);if(inFlight)return inFlight;
    const work=this.fetchLatest(backend,major).catch(()=>null).then(value=>{
      this.cache.set(key,{value,expires:Date.now()+(value?CACHE_MS:RETRY_MS)});
      return value;
    }).finally(()=>this.pending.delete(key));
    this.pending.set(key,work);return work;
  }
  private async fetchLatest(backend:BackendKind,major:string|undefined):Promise<string|null>{
    const url=backend==="codex"?"https://registry.npmjs.org/@openai%2fcodex/latest":
      backend==="claude"?"https://api.github.com/repos/anthropics/claude-code/releases/latest":
      backend==="antigravity"?"https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest":
      "https://api.github.com/repos/anomalyco/opencode/releases?per_page=100";
    const response=await this.request(url,{signal:AbortSignal.timeout(7000),headers:{accept:"application/json","user-agent":"Nexus-provider-version"}});
    if(!response.ok)return null;
    const raw:unknown=await response.json();
    if(backend==="opencode"){
      if(!Array.isArray(raw))return null;
      const versions=raw.filter((x):x is Release=>!!x&&typeof x==="object"&&x.draft===false&&x.prerelease===false)
        .map(x=>typeof x.tag_name==="string"?/^v(\d+\.\d+\.\d+)$/.exec(x.tag_name)?.[1]:undefined)
        .filter((x):x is string=>!!x&&x.split(".")[0]===major);
      return versions.sort((a,b)=>compareVersions(b,a))[0]??null;
    }
    if(!raw||typeof raw!=="object")return null;
    const record=raw as Record<string,unknown>;
    const tag=backend==="codex"?record.version:record.tag_name;
    return typeof tag==="string"?/^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1]??null:null;
  }
}
