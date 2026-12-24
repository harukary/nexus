import { BackendIcon } from "../../components/BackendIcon";
import {NativeLoginSheet} from "./NativeLoginSheet";
import type {NativeMcpLoginView} from "@nexus/client/types";
import React, { useState } from "react";
import { Alert, Linking, Pressable, Text, TextInput, View } from "react-native";
import type { NexusApiClient } from "@nexus/client/client";
import {
  BACKEND_LABELS,
  type BackendKind,
  type McpConnectionView,
  type McpNativePreset,
  type McpOAuthStatusView,
  type McpPresetInput,
  type NativeMcpBackendStatus,
} from "@nexus/client/types";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { useI18n } from "../../i18n/I18nProvider";
import { useTheme } from "../../theme";
import { isRelayCallback } from "../../utils/integrationStatus";

const LOGIN_BACKENDS = new Set<BackendKind>(["codex", "claude", "opencode"]);

export function canBackendNativeLogin(backend: BackendKind): boolean {
  return LOGIN_BACKENDS.has(backend);
}

export function serverStatusForConnection(
  status: NativeMcpBackendStatus[] | undefined,
  backend: BackendKind,
  connectionId: string,
): "connected" | "needs_authentication" | "failed" | "not_reported" | "unknown" | null {
  return (
    status
      ?.find((entry) => entry.backend === backend)
      ?.servers.find((s) => s.id === connectionId)?.status ?? null
  );
}

export function oauthStatusForConnection(
  statuses: McpOAuthStatusView[] | undefined,
  connectionId: string,
): McpOAuthStatusView | undefined {
  return statuses?.find((s) => s.connectionId === connectionId);
}

function parseScopes(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function NativeMcpAddSheet({
  presets,
  backends,
  revision,
  busy,
  onAdd,
}: {
  presets: readonly McpNativePreset[];
  backends: BackendKind[];
  revision: string;
  busy: boolean;
  onAdd: (input: McpPresetInput) => void;
}) {
  const { theme } = useTheme();
  const { locale } = useI18n();
  const l = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const { colors, radius } = theme;
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState(presets[0]?.id ?? "");
  const selectedPreset = presets.find((p) => p.id === preset);
  const [label, setLabel] = useState(selectedPreset?.label ?? "");
  const [selected, setSelected] = useState<BackendKind[]>(backends);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecretEnv, setClientSecretEnv] = useState("");
  const [scopesText, setScopesText] = useState(selectedPreset?.defaultScopes?.join(" ") ?? "");

  const needsClient = Boolean(selectedPreset?.requiresClientConfig);
  const valid = Boolean(
    selectedPreset &&
      label.trim() &&
      selected.length &&
      (!needsClient || clientId.trim().length > 0),
  );
  const toggle = (backend: BackendKind) =>
    setSelected((prev) =>
      prev.includes(backend) ? prev.filter((item) => item !== backend) : [...prev, backend],
    );

  const selectPreset = (nextId: string) => {
    setPreset(nextId);
    const item = presets.find((p) => p.id === nextId);
    if (item) {
      setLabel(item.label);
      setScopesText(item.defaultScopes?.join(" ") ?? "");
      if (item.requiresClientConfig) setShowAdvanced(true);
    }
  };

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={l("共有接続を追加","Add shared connection")}
        disabled={busy || !presets.length || !backends.length}
        onPress={() => {
          setSelected(backends);
          if (selectedPreset?.requiresClientConfig) setShowAdvanced(true);
          setOpen(true);
        }}
        style={{
          minHeight: 44,
          minWidth: 44,
          paddingHorizontal: 14,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.border.default,
          backgroundColor: colors.bg.subtle,
          alignItems: "center",
          justifyContent: "center",
          opacity: busy || !presets.length || !backends.length ? 0.5 : 1,
        }}
      >
        <Text style={{ color: colors.fg.primary, fontWeight: "600", fontSize: 14 }}>
          ＋
        </Text>
      </Pressable>
      <BottomSheetModal
        visible={open}
        onClose={() => setOpen(false)}
        title={l("共有接続を追加", "Add shared connection")}
      >
        <Text style={{ color: colors.fg.secondary, fontSize: 12, lineHeight: 18 }}>
          {l(
            "Host 上の OAuth ゲートウェイで 1 回サインインすれば、Antigravity を含む選択した全バックエンドで共有されます。認証情報は Host の Keychain にのみ保存されます。",
            "Sign in once through the Host-local OAuth gateway and share it across all selected backends, including Antigravity. Tokens stay in the Host Keychain.",
          )}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {presets.map((item) => {
            const active = item.id === preset;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                onPress={() => selectPreset(item.id)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: radius.pill,
                  borderWidth: 1,
                  borderColor: active ? colors.accent.solid : colors.border.default,
                  backgroundColor: active ? colors.accent.soft : colors.bg.subtle,
                }}
              >
                <Text
                  style={{
                    color: active ? colors.accent.text : colors.fg.primary,
                    fontWeight: "600",
                    fontSize: 13,
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <TextInput
          value={label}
          maxLength={100}
          onChangeText={setLabel}
          placeholder={l("表示ラベル", "Display label")}
          placeholderTextColor={colors.fg.muted}
          style={{
            borderWidth: 1,
            borderColor: colors.border.default,
            borderRadius: radius.md,
            paddingHorizontal: 12,
            paddingVertical: 10,
            color: colors.fg.primary,
            backgroundColor: colors.bg.subtle,
          }}
        />
        <View style={{ gap: 6 }}>
          <Text style={{ color: colors.fg.secondary, fontSize: 12, fontWeight: "600" }}>
            {l("共有するバックエンド", "Backends")}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {backends.map((backend) => {
              const active = selected.includes(backend);
              return (
                <Pressable
                  key={backend}
                  accessibilityRole="button"
                  accessibilityLabel={BACKEND_LABELS[backend].full}
                  accessibilityState={{ selected: active }}
                  onPress={() => toggle(backend)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: active ? colors.accent.solid : colors.border.default,
                    backgroundColor: active ? colors.accent.soft : "transparent",
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {active ? <Text style={{ color: colors.accent.text, fontSize: 13 }}>✓</Text> : null}
                    <BackendIcon backend={backend} size={20} decorative />
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() => setShowAdvanced((v) => !v)}
          style={{ paddingVertical: 4 }}
        >
          <Text style={{ color: colors.accent.text, fontSize: 12, fontWeight: "600" }}>
            {needsClient
              ? l("OAuth クライアント設定（必須）", "OAuth client config (required)")
              : showAdvanced
                ? l("詳細 OAuth 設定を隠す", "Hide advanced OAuth client")
                : l("詳細 OAuth 設定（DCR 非対応時）", "Advanced OAuth client (optional)")}
          </Text>
        </Pressable>
        {(showAdvanced || needsClient) ? (
          <View style={{ gap: 8 }}>
            <TextInput
              value={clientId}
              onChangeText={setClientId}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={l("OAuth Client ID", "OAuth Client ID")}
              placeholderTextColor={colors.fg.muted}
              style={{
                borderWidth: 1,
                borderColor: colors.border.default,
                borderRadius: radius.md,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: colors.fg.primary,
                backgroundColor: colors.bg.subtle,
                fontSize: 13,
              }}
            />
            <TextInput
              value={clientSecretEnv}
              onChangeText={setClientSecretEnv}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={l(
                "Client Secret 環境変数名（任意・秘密値ではない）",
                "Client Secret env var name (optional)",
              )}
              placeholderTextColor={colors.fg.muted}
              style={{
                borderWidth: 1,
                borderColor: colors.border.default,
                borderRadius: radius.md,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: colors.fg.primary,
                backgroundColor: colors.bg.subtle,
                fontSize: 13,
              }}
            />
            <TextInput
              value={scopesText}
              onChangeText={setScopesText}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={l("Scopes（スペース区切り・任意）", "Scopes (space-separated, optional)")}
              placeholderTextColor={colors.fg.muted}
              style={{
                borderWidth: 1,
                borderColor: colors.border.default,
                borderRadius: radius.md,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: colors.fg.primary,
                backgroundColor: colors.bg.subtle,
                fontSize: 13,
              }}
            />
            {needsClient ? (
              <Text style={{ color: colors.fg.muted, fontSize: 11, lineHeight: 16 }}>
                {l(
                  "このサービスは動的クライアント登録（DCR）に非対応です。デスクトップ OAuth クライアント ID を入力し、Secret がある場合は Host 側シークレットの環境変数名だけを指定してください。",
                  "This provider does not support Dynamic Client Registration. Enter a Desktop OAuth Client ID and, if confidential, the Host secret env var name.",
                )}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Pressable
          accessibilityRole="button"
          disabled={busy || !valid}
          onPress={() => {
            const scopes = parseScopes(scopesText);
            onAdd({
              preset,
              label: label.trim(),
              backends: selected,
              expectedRevision: revision,
              confirm: true,
              mode: "oauth",
              ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
              ...(clientSecretEnv.trim() ? { clientSecretEnv: clientSecretEnv.trim() } : {}),
              ...(scopes.length ? { scopes } : {}),
            });
            setOpen(false);
          }}
          style={{
            minHeight: 44,
            borderRadius: radius.pill,
            backgroundColor: colors.accent.solid,
            alignItems: "center",
            justifyContent: "center",
            opacity: busy || !valid ? 0.45 : 1,
          }}
        >
          <Text style={{ color: colors.fg.onAccent, fontWeight: "700", fontSize: 14 }}>
            {l("追加してサインインへ進む", "Add service")}
          </Text>
        </Pressable>
      </BottomSheetModal>
    </>
  );
}

export function McpGatewayOAuthControls({
  client,
  connection,
  oauthStatus,
  disabled,
  onDone,
}: {
  client: NexusApiClient;
  connection: McpConnectionView;
  oauthStatus?: McpOAuthStatusView;
  disabled: boolean;
  onDone: () => void;
}) {
  const { theme } = useTheme();
  const { locale } = useI18n();
  const l = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const { colors, radius } = theme;
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [callbackInput, setCallbackInput] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const signedIn = oauthStatus?.state === "signed_in";

  const beginSignIn = async () => {
    setStarting(true);
    setMessage(null);
    setCallbackInput("");
    try {
      const started = await client.startMcpOAuth(connection.id);
      setAuthUrl(started.authorizationUrl);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      setMessage(
        msg ||
          l(
            "サインイン URL を準備できませんでした。OAuth クライアント設定を確認してください。",
            "Could not start sign-in. Check the OAuth client configuration.",
          ),
      );
    } finally {
      setStarting(false);
    }
  };

  const cancelSignIn = async () => {
    if (submitting) return;
    setAuthUrl(null);
    setCallbackInput("");
    try {
      await client.cancelMcpOAuth(connection.id);
    } catch {
      // Best-effort cleanup.
    }
  };

  const submitCallback = async () => {
    const pasted = callbackInput.trim();
    if (!pasted || submitting) return;
    if (!isRelayCallback(pasted)) {
      setMessage(
        l(
          "認証後の localhost または 127.0.0.1 の戻り先 URL 全体を貼り付けてください。",
          "Paste the complete localhost or 127.0.0.1 return URL.",
        ),
      );
      return;
    }
    setSubmitting(true);
    setMessage(null);
    setCallbackInput("");
    try {
      await client.completeMcpOAuth(connection.id, pasted);
      setCallbackInput("");
      setAuthUrl(null);
      setMessage(
        l(
          "サインイン完了。接続済みの全バックエンドからすぐに利用できます。",
          "Signed in. All bound backends can now use this connection.",
        ),
      );
      onDone();
    } catch {
      setMessage(
        l(
          "リダイレクト URL が無効か期限切れです。アドレスバーの URL 全体を貼り付けてください。",
          "Invalid or expired redirect URL. Paste the full URL from the address bar.",
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignOut = () => {
    Alert.alert(
      l("サインアウト", "Sign out"),
      l(
        `Host Keychain から「${connection.label}」の OAuth トークンを削除します。`,
        `Remove the stored OAuth token for "${connection.label}" from the Host Keychain?`,
      ),
      [
        { text: l("キャンセル", "Cancel"), style: "cancel" },
        {
          text: l("サインアウト", "Sign out"),
          style: "destructive",
          onPress: () => {
            void (async () => {
              setSigningOut(true);
              try {
                await client.signOutMcpOAuth(connection.id);
                setMessage(l("サインアウトしました。", "Signed out."));
                onDone();
              } catch {
                setMessage(l("サインアウトに失敗しました。", "Could not sign out."));
              } finally {
                setSigningOut(false);
              }
            })();
          },
        },
      ],
    );
  };

  return (
    <View style={{ gap: 8 }}>
      <Pressable
        accessibilityRole="button"
        disabled={disabled || starting || signingOut || !connection.enabled}
        onPress={() => void beginSignIn()}
        style={{
          minHeight: 42,
          borderRadius: radius.md,
          backgroundColor: signedIn ? colors.bg.subtle : colors.accent.solid,
          borderWidth: signedIn ? 1 : 0,
          borderColor: colors.border.default,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 12,
          opacity: disabled || starting || signingOut || !connection.enabled ? 0.55 : 1,
        }}
      >
        <Text
          style={{
            color: signedIn ? colors.fg.primary : colors.fg.onAccent,
            fontSize: 14,
            fontWeight: "600",
          }}
        >
          {starting
            ? l("認証 URL を準備中…", "Preparing sign-in URL…")
            : signedIn
              ? l("再サインイン（全バックエンド共通）", "Reconnect (shared)")
              : l("サインイン（全バックエンド共通）", "Sign in (all backends)")}
        </Text>
      </Pressable>
      {signedIn ? (
        <Pressable
          accessibilityRole="button"
          disabled={disabled || signingOut || starting}
          onPress={handleSignOut}
          style={{
            minHeight: 38,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border.default,
            alignItems: "center",
            justifyContent: "center",
            opacity: disabled || signingOut || starting ? 0.5 : 1,
          }}
        >
          <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "600" }}>
            {signingOut ? l("サインアウト中…", "Signing out…") : l("サインアウト", "Sign out")}
          </Text>
        </Pressable>
      ) : null}
      {message ? <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{message}</Text> : null}

      <BottomSheetModal
        visible={authUrl !== null}
        onClose={() => void cancelSignIn()}
        title={l(`${connection.label} にサインイン`, `Sign in to ${connection.label}`)}
      >
        <Text style={{ color: colors.fg.secondary, fontSize: 12, lineHeight: 18 }}>
          {l(
            "1. 下のボタンでブラウザを開いて承認してください。\n2. 承認後に 127.0.0.1 のエラー画面が開きます（正常です）。\n3. アドレスバーの URL 全体をコピーして下に貼り付けてください。",
            "1. Open the sign-in page and approve access.\n2. The browser will then open a 127.0.0.1 page that may not load (expected).\n3. Copy that page's full address and paste it below.",
          )}
        </Text>
        {authUrl?.startsWith("https://") ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void Linking.openURL(authUrl).catch(() =>
                setMessage(l("認証ページを開けませんでした。", "Unable to open the sign-in page.")),
              );
            }}
            style={{
              minHeight: 42,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.accent.solid,
              backgroundColor: colors.accent.soft,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: colors.accent.text, fontWeight: "600", fontSize: 14 }}>
              {l("認証ページを開く", "Open sign-in page")}
            </Text>
          </Pressable>
        ) : (
          <Text style={{ color: colors.status.attention, fontSize: 12 }}>
            {l("このリンクはスマホで開けません。Host のブラウザで認証してください。", "This link cannot be opened on phone. Sign in on the Host browser.")}
          </Text>
        )}
        <TextInput
          accessibilityLabel={l("戻り先 URL", "Return URL")}
          value={callbackInput}
          onChangeText={setCallbackInput}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          secureTextEntry
          maxLength={4096}
          multiline={false}
          placeholder="http://127.0.0.1:.../callback?code=..."
          placeholderTextColor={colors.fg.muted}
          editable={!submitting}
          style={{
            borderWidth: 1,
            borderColor: colors.border.default,
            borderRadius: radius.md,
            paddingHorizontal: 12,
            paddingVertical: 10,
            color: colors.fg.primary,
            backgroundColor: colors.bg.subtle,
            fontSize: 13,
          }}
        />
        <Pressable
          accessibilityRole="button"
          disabled={submitting || !callbackInput.trim()}
          onPress={() => void submitCallback()}
          style={{
            minHeight: 44,
            borderRadius: radius.pill,
            backgroundColor: colors.accent.solid,
            alignItems: "center",
            justifyContent: "center",
            opacity: submitting || !callbackInput.trim() ? 0.45 : 1,
          }}
        >
          <Text style={{ color: colors.fg.onAccent, fontWeight: "700", fontSize: 14 }}>
            {submitting ? l("サインインを完了中…", "Finishing sign-in…") : l("サインインを完了", "Finish sign-in")}
          </Text>
        </Pressable>
      </BottomSheetModal>
    </View>
  );
}

export function NativeMcpGuidedLogin({
  client,
  connections,
  revision,
  disabled,
  status,
  onDone,
}: {
  client: NexusApiClient;
  connections: McpConnectionView[];
  revision: string;
  disabled: boolean;
  status?: NativeMcpBackendStatus[];
  onDone: () => void;
}) {
  const { theme } = useTheme();
  const { locale } = useI18n();
  const l = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const { colors, radius } = theme;
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const [relay,setRelay]=useState<NativeMcpLoginView|null>(null);
  const starting=React.useRef(false);
  const cancelledRef=React.useRef(false);
  const activeHostLoginRef=React.useRef<string|null>(null);
  const active=React.useRef<string|null>(null);
  const mounted=React.useRef(true);
  React.useEffect(()=>{
    mounted.current=true;
    return ()=>{
      mounted.current=false;
      cancelledRef.current=true;
      if(active.current)void client.cancelNativeMcpLogin(active.current).catch(()=>{});
      if(activeHostLoginRef.current)void client.cancelNativeMcpLogin(activeHostLoginRef.current).catch(()=>{});
    };
  },[client]);

  const targets = connections.flatMap((connection) => {
    if (connection.auth !== "native" || !connection.enabled) return [];
    return (Object.keys(connection.bindings) as BackendKind[]).flatMap(backend=>{
      if (!connection.bindings[backend]?.enabled || connection.backends[backend]==="disabled" || !canBackendNativeLogin(backend)) return [];
      const currentStatus = serverStatusForConnection(status, backend, connection.id);
      return [{ connection, backend, currentStatus }];
    });
  });

  if (!targets.length) return null;

  const pending = targets.filter((t) => t.currentStatus !== "connected");
  const queue = pending.length ? pending : targets;

  const startRelay=async(step:typeof targets[number])=>{
    if(starting.current||active.current||running)return;
    starting.current=true;
    setRunning(true);
    setProgress(null);
    try{
      const job=await client.startNativeMcpLogin({connectionId:step.connection.id,backend:step.backend,expectedRevision:revision,mode:"relay"});
      if(!mounted.current){void client.cancelNativeMcpLogin(job.id).catch(()=>{});return;}
      active.current=job.id;
      setRelay(job);
    }catch{
      setProgress(l("認証を開始できません。進行中の認証と接続設定を確認してください。","Unable to start. Check pending sign-ins and connection settings."));
    }finally{starting.current=false;if(mounted.current)setRunning(false);}
  };

  const cancelHostSequence = () => {
    cancelledRef.current = true;
    const id = activeHostLoginRef.current;
    activeHostLoginRef.current = null;
    if (id) void client.cancelNativeMcpLogin(id).catch(() => {});
  };

  const runHostSequence = async () => {
    cancelledRef.current = false;
    setRunning(true);
    let failed = 0;
    try {
      for (let i = 0; i < queue.length; i++) {
        if (!mounted.current || cancelledRef.current) break;
        const step = queue[i]!;
        const label = BACKEND_LABELS[step.backend].short;
        setProgress(
          l(
            `${label} を Host で認証中… (${i + 1}/${queue.length})`,
            `Waiting for ${label} on Host… (${i + 1}/${queue.length})`,
          ),
        );
        const started = await client.startNativeMcpLogin({
          connectionId: step.connection.id,
          backend: step.backend,
          expectedRevision: revision,
          mode: "host_browser",
        });
        activeHostLoginRef.current = started.id;
        let current = started;
        for (let poll = 0; poll < 120 && current.state === "running"; poll++) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (!mounted.current || cancelledRef.current) {
            void client.cancelNativeMcpLogin(started.id).catch(() => {});
            break;
          }
          current = await client.getNativeMcpLogin(started.id);
        }
        activeHostLoginRef.current = null;
        if (!mounted.current || cancelledRef.current) break;
        if (current.state !== "completed") failed++;
      }
      if (!mounted.current) return;
      setProgress(
        cancelledRef.current
          ? l("認証をキャンセルしました。", "Sign-in cancelled.")
          : failed === 0
            ? l("認証フローを完了しました。状態を再確認しています。", "Authorization flow finished. Refreshing status.")
            : l(`${failed} 件の認証が完了しませんでした。Host 側で再試行できます。`, `${failed} login(s) did not complete. You can retry on Host.`),
      );
      onDone();
    } catch {
      if (mounted.current) setProgress(l("Host での認証起動に失敗しました。", "Could not start native login on Host."));
    } finally {
      activeHostLoginRef.current = null;
      if (mounted.current) setRunning(false);
    }
  };

  return (
    <View style={{ gap: 6 }}>
      {relay?<NativeLoginSheet key={relay.id} client={client} initial={relay}
        account={connections.find(c=>c.id===relay.connectionId)?.label??relay.nativeName}
        close={()=>{active.current=null;setRelay(null);onDone();}}/>:null}
      {targets.filter(t=>connections.length===1&&(t.backend==="codex"||t.backend==="claude")).map(step=>{
        const name=BACKEND_LABELS[step.backend].short;
        const again=step.currentStatus==="connected";
        return <Pressable key={step.connection.id+step.backend} accessibilityRole="button"
          disabled={disabled||running||!!relay} onPress={()=>void startRelay(step)}
          style={{minHeight:46,backgroundColor:colors.accent.soft,borderRadius:radius.md,flexDirection:"row",gap:6,alignItems:"center",justifyContent:"center"}}>
          <BackendIcon backend={step.backend} size={16} decorative/>
          <Text style={{color:colors.accent.text,fontWeight:"600"}}>{name+" · "+(again?l("スマホで再認証","Reconnect on phone"):l("スマホで認証","Sign in on phone"))}</Text>
        </Pressable>;
      })}
      <Pressable
        accessibilityRole="button"
        disabled={disabled || running || !!relay}
        onPress={() => void runHostSequence()}
        style={{
          minHeight: 40,
          borderRadius: radius.md,
          backgroundColor: colors.bg.subtle,
          borderWidth: 1,
          borderColor: colors.border.default,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 12,
          opacity: disabled || running ? 0.55 : 1,
        }}
      >
        <Text style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "600" }}>
          {running&&starting.current?l("準備中…","Preparing…"):running
            ? l("Host で認証待ち…", "Waiting on Host…")
            : pending.length
              ? l(`未認証の ${pending.length} 件を Host で認証`, `Sign in remaining ${pending.length} on Host`)
              : l("Host で再認証", "Reconnect on Host")}
        </Text>
      </Pressable>
      {running && !starting.current ? (
        <Pressable
          accessibilityRole="button"
          onPress={cancelHostSequence}
          style={{
            minHeight: 44,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border.default,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "600" }}>
            {l("キャンセル", "Cancel")}
          </Text>
        </Pressable>
      ) : null}
      {progress ? <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{progress}</Text> : null}
    </View>
  );
}

export function NativeMcpRemoveButton({
  connection,
  disabled,
  onRemove,
}: {
  connection: McpConnectionView;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { theme } = useTheme();
  const { locale } = useI18n();
  const l = (ja: string, en: string) => (locale === "ja" ? ja : en);
  const { colors, radius } = theme;
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        disabled={disabled || connection.enabled}
        onPress={() =>
          Alert.alert(
            l("接続を削除", "Remove connection"),
            l(
              `「${connection.label}」を Nexus 管理対象から削除します。保存済みトークンも削除されます。`,
              `Remove "${connection.label}" from Nexus-managed MCP? Any stored gateway token is removed.`,
            ),
            [
              { text: l("キャンセル", "Cancel"), style: "cancel" },
              { text: l("削除", "Remove"), style: "destructive", onPress: onRemove },
            ],
          )
        }
        style={{
          minHeight: 42,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.border.default,
          alignItems: "center",
          justifyContent: "center",
          opacity: disabled || connection.enabled ? 0.45 : 1,
        }}
      >
        <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>
          {l("接続を削除", "Remove connection")}
        </Text>
      </Pressable>
      {connection.enabled ? (
        <Text style={{ color: colors.fg.muted, fontSize: 12 }}>
          {l("削除する前に接続を無効にしてください。", "Disable the connection before removal.")}
        </Text>
      ) : null}
    </View>
  );
}
