import type {NativeMcpBackendStatus,ProviderManagementState} from "@nexus/client/types";

type Translate=(ja:string,en:string)=>string;
export function providerLabel(p:ProviderManagementState|undefined,t:Translate){
  if(!p)return t("ログイン状態未確認","Login unconfirmed");
  if(p.installation==="missing")return t("未インストール","Not installed");
  if(!p.configured)return t("無効","Disabled");
  if(p.versionSupported===false)return t("バージョン非対応","Unsupported version");
  if(p.auth==="required")return t("ログインが必要","Sign in required");
  if(p.auth==="authenticated")return t("ログイン済み","Signed in");
  if(p.auth==="credential_available")return t("認証情報あり・未検証","Credentials found, unverified");
  return t("ログイン状態未確認","Login unconfirmed");
}

export function workspaceSummary(row:NativeMcpBackendStatus|undefined,t:Translate){
  if(row?.backend==="opencode")return t("共有接続を使用","Uses shared connections");
  if(row?.appsEnabled===false)return t("Codex Apps が無効","Codex Apps disabled");
  if(!row?.workspace)return t("連携状態未確認","Integrations unconfirmed");
  const labels={gmail:"Gmail","google-drive":"Drive","google-calendar":"Calendar"};
  const names=[...new Set(row.workspace.filter(x=>["connected","available","enabled"].includes(x.state)).map(x=>labels[x.service]))];
  if(names.length)return (row.backend==="antigravity"?t("有効なプラグイン","Enabled plugins"):t("検出済み","Detected"))+" · "+names.join(", ");
  return row.workspace.length?t("連携の状態を確認","Check integration status"):t("Google 連携未検出","No Google integrations detected");
}

export function loginAction(p:ProviderManagementState|undefined){
  if(!p)return "unknown";
  if(!p.configured||p.installation==="missing"||p.installation==="unknown"||p.versionSupported===false||p.hostRestarting||p.updateState==="restart_required")return "manage";
  if(p.auth==="required")return p.loginSupported?"login":"manage";
  return "service";
}

export function isRelayCallback(input:string){
  const raw=input.trim();
  if(!raw||raw.length>4096||/[\r\n\0]/.test(raw))return false;
  try{
    const url=new URL(raw);
    return url.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(url.hostname)
      &&Number(url.port)>0&&!url.username&&!url.password&&Boolean(url.searchParams.get("code"));
  }catch{return false;}
}
