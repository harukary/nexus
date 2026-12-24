import type {BackendKind,McpConnectionView,McpOAuthState,McpOAuthStatusView,NativeMcpBackendStatus,NativeMcpInventoryView,NativeMcpOverlapView,SharedContextSettings} from "./types.js";

export type ManagedMcpState = McpConnectionView["backends"][BackendKind] | McpOAuthState |
  "off" | "unknown" | "connected" | "needs_authentication" | "failed";

export function managedMcpStateLabel(state:ManagedMcpState,translate=(_ja:string,en:string)=>en):string {
  const labels:Record<ManagedMcpState,[string,string]>={
    off:["OFF","Off"],configured:["設定済み","Configured"],pending:["反映待ち","Pending"],
    disabled:["無効","Disabled"],unavailable:["利用不可","Unavailable"],conflict:["名前の衝突","Name conflict"],
    unknown:["未確認","Unknown"],connected:["接続済み","Connected"],signed_in:["認証済み","Signed in"],
    needs_sign_in:["要認証","Needs sign-in"],needs_authentication:["要認証","Needs sign-in"],
    expired:["期限切れ","Expired"],vault_unavailable:["認証情報にアクセス不可","Credential store unavailable"],
    failed:["接続エラー","Connection failed"],
  };
  return translate(...labels[state]);
}

export function managedMcpNeedsAttention(state:ManagedMcpState):boolean {
  return ["needs_sign_in","needs_authentication","expired","failed","vault_unavailable","conflict","unavailable"].includes(state);
}

export function connectionHasOverlap(connection:McpConnectionView,native?:NativeMcpInventoryView):boolean {
  return !!native?.overlaps.some(o=>o.connectionId===connection.id&&
    (o.kind==="name_conflict"||(o.managedEnabled&&o.nativeEnabled!=="disabled")));
}

export function managedMcpState(
  connection: SharedContextSettings["mcp"]["items"][number],
  backend: BackendKind,
  enabled: SharedContextSettings["mcp"]["backendMcpEnabled"] | undefined,
  native: readonly NativeMcpBackendStatus[] | undefined,
  oauth: readonly McpOAuthStatusView[] | undefined,
): ManagedMcpState {
  if (!connection.enabled || !connection.bindings[backend]?.enabled || enabled?.[backend] === false) return "off";
  const configured = connection.backends[backend];
  if (configured !== "configured") return configured;
  if (connection.auth === "oauth") return oauth?.find(s => s.connectionId === connection.id)?.state ?? "unknown";
  if (connection.auth === "native") {
    const state = native?.find(s => s.backend === backend)?.servers.find(s => s.id === connection.id)?.status;
    return state === "not_reported" ? "unknown" : state ?? "unknown";
  }
  return configured;
}

export type McpActivationTarget={kind:"connection";id:string}|{kind:"binding";id:string;backend:BackendKind}|{kind:"backend";backend:BackendKind}|{kind:"native";id:string};

/** Only warn for newly activated paths. Configured does not imply auth. */
export function mcpActivationConflicts(mcp:SharedContextSettings["mcp"],target:McpActivationTarget):NativeMcpOverlapView[]{
  const native=mcp.native;
  if(!native)return [];
  if(target.kind==="native"){
    const row=native.items.find(item=>item.id===target.id);
    return row?.enabled==="enabled"?[]:native.overlaps.filter(o=>o.nativeId===target.id&&o.managedEnabled);
  }
  return native.overlaps.filter(overlap=>{
    if(overlap.managedEnabled)return false;
    if(overlap.kind!=="name_conflict"&&overlap.nativeEnabled==="disabled")return false;
    const c=mcp.items.find(item=>item.id===overlap.connectionId);
    const b=c?.bindings[overlap.backend];
    if(!c||!b)return false;
    if(target.kind==="backend")return target.backend===overlap.backend&&c.enabled&&b.enabled;
    if(target.id!==c.id)return false;
    if(target.kind==="connection")return mcp.backendMcpEnabled[overlap.backend]&&b.enabled;
    return target.backend===overlap.backend&&c.enabled&&mcp.backendMcpEnabled[overlap.backend];
  });
}

export function nativeOverlapLabels(native:NativeMcpInventoryView,conflicts:NativeMcpOverlapView[]):string[]{
  return [...new Set(conflicts.map(o=>native.items.find(item=>item.id===o.nativeId)?.label??"Native MCP"))];
}

export function nativeMcpInstructions(backend:BackendKind):string{
  switch(backend){
    case "codex":return "Use Codex MCP or Apps settings to enable or disable this native registration.";
    case "claude":return "Use Claude Code /mcp in the relevant project. Claude.ai connectors can also be disabled in native settings.";
    case "antigravity":return "Use Antigravity /mcp or its native MCP manager.";
    case "opencode":return "Use OpenCode /mcps or its project configuration.";
  }
}

export const workspaceServices = {
  gmail: "Gmail",
  "google-drive": "Google Drive",
  "google-calendar": "Google Calendar",
} as const;

const settings = {
  codex: "https://chatgpt.com/#settings/Connectors",
  claude: "https://claude.ai/customize/connectors",
  antigravity: "https://antigravity.google/docs/marketplace/",
  opencode: null,
};

export function workspaceRoutes(
  service: keyof typeof workspaceServices,
  configured: readonly BackendKind[],
  observations: readonly import("./types.js").NativeMcpBackendStatus[] | undefined,
  translate = (_ja: string, en: string) => en,
) {
  const labels = {
    available: translate("アプリ利用可","App available"),
    disabled: translate("無効","Disabled"),
    inaccessible: translate("アクセス不可","No access"),
    connected: translate("CLI 接続済み","CLI connected"),
    sign_in: translate("ログインが必要","Sign in required"),
    enabled: translate("プラグイン有効","Plugin enabled"),
    unknown: translate("未確認","Unknown"),
  };
  const catalogReasons = {
    catalog_timeout: translate("一覧取得がタイムアウト","Catalog lookup timed out"),
    catalog_request_failed: translate("一覧を取得できませんでした","Catalog lookup failed"),
    catalog_response_invalid: translate("一覧の応答を確認できませんでした","Invalid catalog response"),
    catalog_incomplete: translate("一覧の取得が途中で終了","Catalog lookup incomplete"),
  };
  return configured.map(backend => {
    const observation = observations?.find(row => row.backend === backend);
    const inventory = observation?.workspace;
    const matches = inventory?.filter(row => row.service === service);
    const setup = backend === "codex" && observation?.appsEnabled === false ? "codex" as const
      : backend === "antigravity" && service === "gmail" && matches?.length === 0 ? "antigravity" as const : null;
    const status = setup==="codex"&&observation?.appsSetup==="waiting"?translate("処理終了待ち","Waiting for idle")
      :setup==="codex"&&observation?.appsSetup==="expired"?translate("予約期限切れ","Request expired")
      :setup==="codex"&&observation?.appsSetup==="failed"?translate("反映未確認","Change unconfirmed")
      :setup === "codex" ? translate("Apps が無効","Apps disabled")
      : setup === "antigravity" ? translate("プラグイン未導入","Plugin not installed")
      : backend === "opencode" ? translate("共有 MCP を使用","Use shared MCP")
      : !matches ? labels.unknown : !matches.length ? translate("未検出","Not detected")
      : matches.map(row => row.reason ? catalogReasons[row.reason] ?? labels.unknown : labels[row.state] ?? labels.unknown).join(" / ");
    const url = backend==="antigravity" && service==="gmail" ? settings.antigravity+"?plugin=gmail" : settings[backend];
    return {backend, status, url, setup, active: !setup && matches?.some(m=>m.state==="connected"||m.state==="available")};
  });
}

export function workspaceOverlap(input: Pick<import("./types.js").McpPresetInput,"preset"|"backends">,
  observations: readonly import("./types.js").NativeMcpBackendStatus[] | undefined) {
  return input.backends.filter(backend => observations?.some(row => row.backend === backend &&
    row.workspace?.some(item => item.service === serviceGroup(input.preset) &&
      ["available","enabled","connected"].includes(item.state))));
}


// Presentation only. Preserve IDs for authorization, edits and deletion.
export function serviceGroup(id:string){
  return /^gmail[-_]/i.test(id) ? "gmail" : id;
}

export function serviceDirectory<T extends {serviceId:string;serviceLabel:string}>(rows:readonly T[]){
  const groups=new Map<string,{id:string;name:string;label:string;workspace:keyof typeof workspaceServices|null;connections:T[]}>();
  for(const key of Object.keys(workspaceServices) as (keyof typeof workspaceServices)[]){
    const name=workspaceServices[key];
    groups.set(key,{id:key,name,label:name,workspace:key,connections:[]});
  }
  for(const row of rows){
    const id=serviceGroup(row.serviceId);
    if(!groups.has(id))groups.set(id,{id,name:row.serviceLabel,label:row.serviceLabel,workspace:null,connections:[]});
    groups.get(id)!.connections.push(row);
  }
  return [...groups.values()];
}

type NativeStatus=import("./types.js").NativeMcpBackendStatus;
export function appsPollInterval(rows?:readonly NativeStatus[]){
  const state=rows?.find(row=>row.backend==="codex")?.appsSetup;
  return state==="waiting"||state==="applying"?10000:false;
}

export function codexOverlap(row:NativeStatus|undefined,item:import("./types.js").McpConnectionView,native?:NativeMcpInventoryView){
  return row?.backend==="codex"&&row.appsEnabled!==false&&item.enabled&&
    !!item.bindings.codex?.enabled&&item.backends.codex==="configured"&&
    (!!row.workspace?.some(app=>app.service===serviceGroup(item.serviceId)&&app.state==="available") ||
     !!native?.overlaps.some(o=>o.backend==="codex"&&o.connectionId===item.id&&o.managedEnabled&&o.nativeEnabled==="enabled"&&
       native.items.some(app=>app.id===o.nativeId&&app.source==="app")));
}
