import { BackendName } from "../../components/BackendIcon";
import React, { useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useQueries } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { BookOpen, Check, ChevronRight, Clock, Cloud, Download, ExternalLink, Minus, Plus, Monitor, Palette } from "lucide-react-native";
import { openSitePage, type SitePage } from "../../utils/siteLinks";
import {HostManagementSheet} from "./HostManagementSheet";
import { BottomSheetModal } from "../../components/BottomSheetModal";
import { HostSelector } from "../../components/HostSelector";
import { StatusBadge } from "../../components/StatusBadge";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { HostScope, useAuth } from "../../state/authStore";
import { resolveHostIndex } from "../../utils/hostSelection";
import { conversationRouteParams } from "../../utils/conversationNavigation";
import { HostSharedContextPane } from "../skills/HostSharedContextPane";
import { ActivityScreen } from "./ActivityScreen";
import { useCloudAccount } from "../../state/cloudAccount";
import {useScreenActive} from "../../state/screenActivity";
import {CLIENT_INFO_POLL_MS,CLIENT_INFO_STALE_MS} from "../../utils/pollingPolicy";
import {
  MONO_FONT_FAMILY,
  TABULAR_NUMS,
  THEME_PRESET_META,
  THEME_PRESET_ORDER,
  useTheme,
  type AppearanceMode,
  type ToolCallDisplayMode
} from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { type ClientInfo } from "@nexus/client/types";

/** These only select how data is transferred, so they are not listed as features. */
type CapabilityKey = Exclude<keyof ClientInfo["capabilities"], "activityCompact" | "artifactThumbnails">;

const CAPABILITY_ORDER: readonly CapabilityKey[] = [
  "forks",
  "handoff",
  "files",
  "pages",
  "gitDiff",
  "artifacts",
  "goals",
  "usage",
  "queue",
  "reviewComments",
  "worktreeCreate",
  "messageSearch",
  "projectIcon",
  "push"
];

const CAPABILITY_LABELS: Record<CapabilityKey, { ja: string; en: string }> = {
  forks: { ja: "会話の分岐", en: "Conversation forks" },
  handoff: { ja: "Backend間の引き継ぎ", en: "Cross-backend handoff" },
  files: { ja: "ファイル閲覧", en: "File browsing" },
  pages: { ja: "Pages", en: "Pages" },
  gitDiff: { ja: "Git 差分", en: "Git diff" },
  artifacts: { ja: "添付・成果物", en: "Attachments & artifacts" },
  goals: { ja: "Goal", en: "Goals" },
  usage: { ja: "利用枠", en: "Usage" },
  queue: { ja: "送信キュー", en: "Send queue" },
  reviewComments: { ja: "レビューコメント", en: "Review comments" },
  worktreeCreate: { ja: "Worktree 作成", en: "Worktree creation" },
  messageSearch: { ja: "会話内検索", en: "Search within a thread" },
  projectIcon: { ja: "プロジェクトアイコン縮小配信", en: "Project icon thumbnails" },
  push: { ja: "プッシュ通知", en: "Push notifications" }
};

export type SettingsSection="overview"|"hosts"|"host"|"appearance"|"context"|"automations";
export function SettingsScreen({section="overview",hostId,deviceId,onBack}:{
  section?:SettingsSection;hostId?:string;deviceId?:string;onBack?:()=>void
}={}) {
  const router = useRouter();
  const screenActive=useScreenActive();
  const { hosts, activeProfile, renameProfile, disconnectProfile } = useAuth();
  const { configured:cloudConfigured,plusActive }=useCloudAccount();
  const { theme, preferences, updatePreferences } = useTheme();
  const { t, locale } = useI18n();
  const { colors, radius, codeSurface } = theme;

  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const infoQueries = useQueries({queries: hosts.map(h => ({
    queryKey: ["client-info",h.profile.serverId,h.profile.deviceId],
    enabled: Boolean(h.client&&screenActive),
    queryFn: ({signal}) => h.client!.getClientInfo(signal),
    staleTime: CLIENT_INFO_STALE_MS,
    refetchInterval: screenActive ? CLIENT_INFO_POLL_MS : false
  }))});
  const hostIndex=hosts.findIndex(h=>h.profile.serverId===hostId&&h.profile.deviceId===deviceId);
  const detailHost=hosts[hostIndex];
  const detailInfo=detailHost?.client?infoQueries[hostIndex]?.data:undefined;
  const detailCapabilities=CAPABILITY_ORDER.filter(key=>detailInfo?.capabilities[key]===true);
  const open=(next:"hosts"|"appearance"|"host"|"context"|"automations",target?:{serverId:string;deviceId:string})=>router.push({pathname:"/settings/[section]",params:{section:next,...(target?{hostId:target.serverId,deviceId:target.deviceId}:{})}});
  const knownCount=hosts.filter((h,i)=>h.client&&infoQueries[i].isSuccess&&!infoQueries[i].isError).length;
  const checking=hosts.some((h,i)=>h.client&&!infoQueries[i].isSuccess&&!infoQueries[i].isError);
  const settingRow=(label:string,subtitle:string,Icon:typeof Monitor,action:()=>void)=><Pressable accessibilityRole="button" onPress={action} style={[styles.settingRow,{borderBottomColor:colors.border.subtle}]}>
    <Icon size={21} color={colors.fg.secondary}/>
    <View style={{flex:1,minWidth:0,gap:4}}>
      <Text style={{fontSize:15,fontWeight:"600",color:colors.fg.primary}}>{label}</Text>
      <Text numberOfLines={2} style={{fontSize:12,color:colors.fg.secondary}}>{subtitle}</Text>
    </View><ChevronRight size={18} color={colors.fg.muted}/>
  </Pressable>;
  const siteRow=(label:string,page:SitePage)=><Pressable key={page||"home"} accessibilityRole="link" onPress={()=>openSitePage(page,locale)} style={[styles.settingRow,{borderBottomColor:colors.border.subtle}]}>
    <Text style={{flex:1,fontSize:15,color:colors.fg.primary}}>{label}</Text><ExternalLink size={17} color={colors.fg.muted}/>
  </Pressable>;
  const [editing,setEditing]=useState<{serverId:string;name:string}|null>(null);
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);

  const removeHost=(serverId:string,name:string,connected:boolean)=>{
    // The detail screen has nothing left to show once its Host is gone.
    const remove=(revoke:boolean)=>disconnectProfile(serverId,revoke).then(()=>onBack?.());
    Alert.alert(L("ホストの接続解除","Disconnect host"), name+" · "+L("他のPCには影響しません。","Other hosts are unaffected."),[
      {text:L("キャンセル","Cancel"),style:"cancel"},
      {text:L("接続解除","Disconnect"),style:"destructive",onPress:()=>{
        void remove(connected).catch(e=>Alert.alert(L("接続解除に失敗しました","Disconnect failed"),e instanceof Error?e.message:String(e),[
          {text:L("閉じる","Close"),style:"cancel"},
          {text:L("端末からのみ削除","Remove from this device only"),style:"destructive",onPress:()=>{void remove(false).catch(err=>Alert.alert(L("削除できません","Remove failed"),String(err)));}}
        ]));
      }}
    ]);
  };

  if (section === "context") {
    const selectedIndex = resolveHostIndex(hosts, activeProfile?.serverId ?? null);
    const selectedHost = hosts[selectedIndex];
    return (
      <View style={[styles.shell, { backgroundColor: colors.bg.chrome }]}>
        <HostSelector />
        <View
          style={[
            styles.canvas,
            {
              backgroundColor: colors.bg.canvas,
              borderTopLeftRadius: radius.sheet,
              borderTopRightRadius: radius.sheet
            }
          ]}
        >
          {selectedHost?.client ? (
            <HostScope serverId={selectedHost.profile.serverId}>
              <HostSharedContextPane />
            </HostScope>
          ) : (
            <Text style={{ padding: 16, fontSize: 13, color: colors.fg.secondary }}>
              {selectedHost
                ? L("設定から再ペアリングしてください。", "Host unavailable. Pair again in Settings.")
                : L("設定からホストを追加してください。", "Pair a host in Settings.")}
            </Text>
          )}
        </View>
      </View>
    );
  }

  if (section === "automations") {
    return (
      <View style={[styles.shell, { backgroundColor: colors.bg.chrome }]}>
        <ActivityScreen
          mode="automation"
          onSelectConversation={target =>
            router.push({ pathname: "/conversation/[id]", params: conversationRouteParams(target) })
          }
        />
      </View>
    );
  }

  return (
    <View style={[styles.shell, { backgroundColor: colors.bg.chrome }]}>
      <View
        style={[
          styles.canvas,
          {
            backgroundColor: colors.bg.canvas,
            borderTopLeftRadius: radius.sheet,
            borderTopRightRadius: radius.sheet
          }
        ]}
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {section==="overview"?<>
            {settingRow("Hosts",checking?L("接続状態を確認中","Checking connections"):L(knownCount+" / "+hosts.length+" 接続済み",knownCount+" / "+hosts.length+" connected"),Monitor,()=>open("hosts"))}
            {cloudConfigured?settingRow("Nexus Connect",plusActive?L("利用中","Active"):L("アカウント・契約・通知","Account, subscription & notifications"),Cloud,()=>router.push("/connect")):null}
            <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:24}]}>{L("環境設定","Preferences")}</Text>
            {settingRow("Context",L("Skills・Prompts・Subagents・MCP・Hooks","Skills, Prompts, Subagents, MCP & Hooks"),BookOpen,()=>open("context"))}
            {settingRow(t("settingsAppearance"),[preferences.appearance==="system"?t("appearanceSystem"):preferences.appearance==="light"?t("appearanceLight"):t("appearanceDark"),locale==="ja"?THEME_PRESET_META[preferences.preset].labelJa:THEME_PRESET_META[preferences.preset].labelEn].join(" · "),Palette,()=>open("appearance"))}
            <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:24}]}>{L("詳細","Advanced")}</Text>
            {settingRow("Automations",L("定期実行・トリガー定義と実行履歴","Scheduled tasks, triggers & run history"),Clock,()=>open("automations"))}
            <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:24}]}>{L("このアプリについて","About")}</Text>
            {settingRow(L("Mac版とホストを入手","Get Nexus for Mac"),L("デスクトップアプリとホストの導入手順","Desktop app and Host setup"),Download,()=>openSitePage("download/",locale))}
            {siteRow(L("Webサイト","Website"),"")}
            {siteRow(L("サポート","Support"),"support/")}
            {siteRow(L("利用規約","Terms of use"),"terms/")}
            {siteRow(L("プライバシーポリシー","Privacy policy"),"privacy/")}
          </>:null}
          {section==="hosts"?<>
            {!hosts.length?<Text style={{paddingVertical:16,color:colors.fg.secondary}}>{L("ホストを追加してください。","Add a Host to get started.")}</Text>:null}
            {!hosts.length?<Pressable accessibilityRole="link" onPress={()=>openSitePage("download/",locale)} style={{minHeight:44,justifyContent:"center"}}><Text style={{color:colors.accent.text,fontWeight:"600"}}>{L("ホストの入れ方","How to install a Host")}</Text></Pressable>:null}
            {hosts.map((h,i)=>{
              const p=h.profile,q=infoQueries[i],online=Boolean(h.client&&q.isSuccess&&!q.isError);
              return <Pressable key={p.serverId+":"+p.deviceId} accessibilityRole="button" onPress={()=>open("host",p)} style={[styles.settingRow,{borderBottomColor:colors.border.subtle}]}>
                <Monitor size={21} color={colors.fg.secondary}/>
                <View style={{flex:1,minWidth:0,gap:4}}>
                  <Text numberOfLines={1} style={{fontSize:15,fontWeight:"600",color:colors.fg.primary}}>{p.displayName}</Text>
                  <Text numberOfLines={1} style={{fontSize:12,color:colors.fg.secondary}}>{h.client&&q.data?"Nexus "+q.data.serverVersion:"—"}</Text>
                </View>
                <StatusBadge
                  compact
                  kind={online ? "success" : !h.client ? "attention" : q.isError ? "offline" : "running"}
                  label={online ? L("接続済み", "Online") : !h.client ? L("再ペアリング", "Pair again") : q.isError ? L("未接続", "Offline") : L("確認中", "Checking")}
                />
                <ChevronRight size={18} color={colors.fg.muted}/>
              </Pressable>;
            })}
            {!hosts.length?<Pressable accessibilityRole="button" onPress={()=>router.push("/pair")} style={[styles.settingRow,{borderBottomColor:colors.border.subtle}]}>
              <Plus size={21} color={colors.accent.text}/>
              <Text style={{flex:1,fontSize:15,fontWeight:"600",color:colors.accent.text}}>{L("ホストを追加","Pair host")}</Text>
            </Pressable>:null}
          </>:null}
          {section==="host"?detailHost?(()=>{
            const connectionDetails=<View style={{gap:8}}>
              <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary}]}>{L("接続情報","Connection")}</Text>
              <Text selectable style={{fontSize:12,color:colors.fg.secondary,fontFamily:MONO_FONT_FAMILY}}>{detailHost.profile.origin}</Text>
              {detailInfo?<Text style={{fontSize:13,color:colors.fg.secondary}}>API {detailInfo.apiVersion}</Text>:null}
              {detailInfo?.backends.configured.length?<View style={{flexDirection:"row",flexWrap:"wrap",gap:10}}>{detailInfo.backends.configured.map(b=><BackendName key={b} backend={b} size={14} style={{fontSize:13,color:colors.fg.secondary}}/>)}</View>:null}
              <Pressable accessibilityRole="button" onPress={()=>{setError("");setEditing({serverId:detailHost.profile.serverId,name:detailHost.profile.displayName});}} style={{minHeight:44,justifyContent:"center"}}>
                <Text style={{fontSize:14,fontWeight:"600",color:colors.accent.text}}>{L("名前を変更","Rename")}</Text>
              </Pressable>
              {detailCapabilities.length?<><Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary}]}>{t("settingsCapabilities")}</Text>
                {detailCapabilities.map(key=><View key={key} style={styles.capRow}><Check size={15} color={colors.status.success}/><Text style={{fontSize:14,color:colors.fg.primary}}>{locale==="ja"?CAPABILITY_LABELS[key].ja:CAPABILITY_LABELS[key].en}</Text></View>)}
              </>:null}
            </View>;
            const disconnectAction=<Pressable accessibilityRole="button" onPress={()=>removeHost(detailHost.profile.serverId,detailHost.profile.displayName,Boolean(detailHost.client))} style={{minHeight:48,justifyContent:"center"}}>
              <Text style={{fontSize:14,fontWeight:"600",color:colors.status.danger}}>{L("ホストの接続を解除","Disconnect host")}</Text>
            </Pressable>;
            return detailHost.client?<HostManagementSheet embedded key={detailHost.profile.serverId+":"+detailHost.profile.deviceId+":"+detailHost.epoch} host={detailHost} onClose={()=>onBack?.()} connectionDetails={connectionDetails} advancedActions={disconnectAction}/>:<>
              {connectionDetails}
              <Pressable accessibilityRole="button" onPress={()=>router.push("/pair")} style={{minHeight:48,justifyContent:"center"}}><Text style={{color:colors.accent.text,fontWeight:"600"}}>{L("再ペアリング","Pair again")}</Text></Pressable>
              {disconnectAction}
            </>;
          })():<Text style={{color:colors.fg.secondary,paddingVertical:20}}>{L("ホストを利用できません。","Host unavailable.")}</Text>:null}
          {section==="appearance"?<>
          {/* 2. Appearance with Live Preview */}
          <Text accessibilityRole="header" style={[styles.sectionTitle, { color: colors.fg.secondary }]}>{L("テーマ","Theme")}</Text>
          <View style={[styles.group, { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: 0, padding: 0, gap: 8 }]}>
            {/* Appearance mode */}
            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "500" }}>
                {L("カラーモード","Color scheme")}
              </Text>
              <View style={styles.segRow}>
                {(["system", "light", "dark"] as AppearanceMode[]).map((mode) => {
                  const active = preferences.appearance === mode;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: active }}
                      onPress={() => updatePreferences({ appearance: mode })}
                      style={[
                        styles.segChip,
                        {
                          backgroundColor: active ? colors.accent.solid : colors.bg.canvas,
                          borderColor: active ? colors.accent.solid : colors.border.default,
                          borderRadius: radius.pill
                        }
                      ]}
                    >
                      <Text style={{ color: active ? colors.fg.onAccent : colors.fg.primary, fontSize: 13, fontWeight: "600" }}>
                        {mode === "system"
                          ? t("appearanceSystem")
                          : mode === "light"
                            ? t("appearanceLight")
                            : t("appearanceDark")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* 5 Presets */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "500" }}>
                {t("themePreset")}
              </Text>
              <View style={styles.swatchRow}>
                {THEME_PRESET_ORDER.map((id) => {
                  const meta = THEME_PRESET_META[id];
                  const active = preferences.preset === id;
                  const swatchColor = theme.colorScheme === "dark" ? meta.swatchDark : meta.swatchLight;
                  return (
                    <Pressable
                      key={id}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: active }}
                      onPress={() => updatePreferences({ preset: id })}
                      style={[
                        styles.swatchBtn,
                        {
                          borderColor: active ? colors.accent.border : colors.border.subtle,
                          backgroundColor: active ? colors.accent.soft : colors.bg.canvas,
                          borderRadius: radius.sm
                        }
                      ]}
                    >
                      <View style={[styles.swatchCircle, { backgroundColor: swatchColor }]} />
                      <Text style={{ color: colors.fg.primary, fontSize: 11, fontWeight: active ? "600" : "400" }}>
                        {locale === "ja" ? meta.labelJa : meta.labelEn}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* True Black */}
            <View style={styles.switchRow}>
              <Text style={{ color: colors.fg.primary, fontSize: 14, flex: 1 }}>{t("trueBlack")}</Text>
              <ThemedSwitch
                accessibilityLabel={t("trueBlack")}
                value={preferences.trueBlack}
                onValueChange={(val) => updatePreferences({ trueBlack: val })}
              />
            </View>
          </View>

          <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:20}]}>{L("文字設定","Typography")}</Text>
          <View style={[styles.group, { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: 0, padding: 0, gap: 8 }]}>
            {/* Base Font Size */}
            <View style={styles.switchRow}>
              <Text style={{ color: colors.fg.primary, fontSize: 14, flex: 1 }}>
                {`${t("baseFontSize")} · ${preferences.baseFontSize}pt`}
              </Text>
              <View style={styles.stepper}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("baseFontSize")} -1`}
                  accessibilityState={{ disabled: preferences.baseFontSize <= 11 }}
                  disabled={preferences.baseFontSize <= 11}
                  onPress={() => updatePreferences({ baseFontSize: Math.max(11, preferences.baseFontSize - 1) })}
                  style={[styles.stepBtn, { borderColor: colors.border.default, borderRadius: radius.sm, opacity: preferences.baseFontSize <= 11 ? 0.4 : 1 }]}
                >
                  <Minus size={15} color={colors.fg.primary} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("baseFontSize")} +1`}
                  accessibilityState={{ disabled: preferences.baseFontSize >= 22 }}
                  disabled={preferences.baseFontSize >= 22}
                  onPress={() => updatePreferences({ baseFontSize: Math.min(22, preferences.baseFontSize + 1) })}
                  style={[styles.stepBtn, { borderColor: colors.border.default, borderRadius: radius.sm, opacity: preferences.baseFontSize >= 22 ? 0.4 : 1 }]}
                >
                  <Plus size={15} color={colors.fg.primary} />
                </Pressable>
              </View>
            </View>

            {/* Code Font Size (Auto or 8..18) — always two rows so toggling Auto never shifts layout */}
            <View style={styles.switchRow}>
              <Text style={{ color: colors.fg.primary, fontSize: 14, flex: 1 }}>
                {t("codeFontSize")}
              </Text>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, marginRight: 8 }}>{t("codeFontAuto")}</Text>
              <ThemedSwitch
                accessibilityLabel={`${t("codeFontSize")} ${t("codeFontAuto")}`}
                value={preferences.codeFontSize === null}
                onValueChange={(auto) =>
                  updatePreferences({
                    codeFontSize: auto ? null : Math.min(18, Math.max(8, Math.round(codeSurface.fontSize)))
                  })
                }
              />
            </View>
            <View style={styles.switchRow}>
              <Text style={{ color: preferences.codeFontSize === null ? colors.fg.muted : colors.fg.secondary, fontSize: 13, flex: 1, fontVariant: [...TABULAR_NUMS] }}>
                {preferences.codeFontSize === null ? `${codeSurface.fontSize}pt` : `${preferences.codeFontSize}pt`}
              </Text>
              <View style={styles.stepper}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("codeFontSize")} -1`}
                  accessibilityState={{ disabled: preferences.codeFontSize === null || preferences.codeFontSize <= 8 }}
                  disabled={preferences.codeFontSize === null || preferences.codeFontSize <= 8}
                  onPress={() =>
                    updatePreferences({ codeFontSize: Math.max(8, (preferences.codeFontSize ?? 12) - 1) })
                  }
                  style={[styles.stepBtn, { borderColor: colors.border.default, borderRadius: radius.sm, opacity: preferences.codeFontSize === null || preferences.codeFontSize <= 8 ? 0.35 : 1 }]}
                >
                  <Minus size={15} color={colors.fg.primary} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("codeFontSize")} +1`}
                  accessibilityState={{ disabled: preferences.codeFontSize === null || preferences.codeFontSize >= 18 }}
                  disabled={preferences.codeFontSize === null || preferences.codeFontSize >= 18}
                  onPress={() =>
                    updatePreferences({ codeFontSize: Math.min(18, (preferences.codeFontSize ?? 12) + 1) })
                  }
                  style={[styles.stepBtn, { borderColor: colors.border.default, borderRadius: radius.sm, opacity: preferences.codeFontSize === null || preferences.codeFontSize >= 18 ? 0.35 : 1 }]}
                >
                  <Plus size={15} color={colors.fg.primary} />
                </Pressable>
              </View>
            </View>

            {/* Code Word Break */}
            <View style={styles.switchRow}>
              <Text style={{ color: colors.fg.primary, fontSize: 14, flex: 1 }}>{t("codeWordBreak")}</Text>
              <ThemedSwitch
                accessibilityLabel={t("codeWordBreak")}
                value={preferences.codeWordBreak}
                onValueChange={(val) => updatePreferences({ codeWordBreak: val })}
              />
            </View>
          </View>

          <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:20}]}>{L("ナビゲーション","Navigation")}</Text>
          <View style={styles.switchRow}>
            <View style={{flex:1,gap:2}}>
              <Text style={{color:colors.fg.primary,fontSize:14}}>{L("Pages タブを表示","Show Pages tab")}</Text>
              <Text style={{color:colors.fg.secondary,fontSize:12}}>{L("Project の Files と会話のリンクからは、オフでも開けます。","Pages also open from Project › Files and from links in threads.")}</Text>
            </View>
            <ThemedSwitch accessibilityLabel={L("Pages タブを表示","Show Pages tab")} value={preferences.pagesTab} onValueChange={(val) => updatePreferences({ pagesTab: val })}/>
          </View>

          <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:20}]}>{L("会話","Conversation")}</Text>
          <View style={[styles.group, { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: 0, padding: 0, gap: 8 }]}>
            {/* Tool Call Default */}
            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, fontWeight: "500" }}>
                {t("toolCallDefault")}
              </Text>
              <View style={styles.segRow}>
                {(["collapsed", "summary", "expanded"] as ToolCallDisplayMode[]).map((mode) => {
                  const active = preferences.toolCallDefault === mode;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: active }}
                      onPress={() => updatePreferences({ toolCallDefault: mode })}
                      style={[
                        styles.segChip,
                        {
                          backgroundColor: active ? colors.accent.solid : colors.bg.canvas,
                          borderColor: active ? colors.accent.solid : colors.border.default,
                          borderRadius: radius.pill
                        }
                      ]}
                    >
                      <Text style={{ color: active ? colors.fg.onAccent : colors.fg.primary, fontSize: 12, fontWeight: "600" }}>
                        {mode === "collapsed"
                          ? t("toolCollapsed")
                          : mode === "summary"
                            ? t("toolSummary")
                            : t("toolExpanded")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>

          <Text accessibilityRole="header" style={[styles.sectionTitle,{color:colors.fg.secondary,marginTop:24}]}>{L("プレビュー","Preview")}</Text>
            {/* Live Preview */}
            <View
              style={[
                styles.previewBox,
                { backgroundColor: colors.bg.canvas, borderColor: colors.border.subtle, borderRadius: radius.md }
              ]}
            >
              <View style={[styles.previewBubble, { backgroundColor: colors.accent.solid, borderRadius: radius.lg }]}>
                <Text style={{ color: colors.fg.onAccent, fontSize: theme.typography.baseFontSize }}>
                  {locale === "ja" ? "Diff を確認して" : "Check the diff"}
                </Text>
              </View>
              <Text style={{ color: colors.fg.primary, fontSize: theme.typography.baseFontSize, lineHeight: theme.typography.bodyLineHeight }}>
                {locale === "ja" ? "3 ファイルの変更を確認しました。" : "Reviewed 3 changed files."}
              </Text>
              <View style={{ backgroundColor: colors.code.bg, padding: 8, borderRadius: radius.sm }}>
                <Text style={{ fontFamily: MONO_FONT_FAMILY, fontSize: codeSurface.fontSize, color: colors.fg.primary }}>
                  const theme = resolveTheme(prefs);
                </Text>
              </View>
            </View>

          </>:null}
        </ScrollView>

        {editing ? <BottomSheetModal visible title={L("ホスト名を変更","Rename host")} onClose={()=>{if(!saving)setEditing(null);}}>
          <TextInput value={editing.name} onChangeText={name=>setEditing(prev=>prev?{...prev,name}:null)} autoFocus maxLength={80} style={{minHeight:44,color:colors.fg.primary,borderWidth:1,borderColor:colors.border.default,borderRadius:radius.sm,paddingHorizontal:10}} />
          {error?<Text style={{color:colors.status.danger,fontSize:12}}>{error}</Text>:null}
          <Pressable disabled={saving||!editing.name.trim()} style={[styles.inlineBtn,{borderColor:colors.border.default,borderRadius:radius.sm,opacity:saving?.4:1}]} onPress={()=>{setSaving(true);setError("");void renameProfile(editing.serverId,editing.name).then(()=>setEditing(null)).catch(e=>setError(String(e))).finally(()=>setSaving(false));}}><Text style={{fontWeight:"600",color:colors.accent.text}}>{L("保存","Save")}</Text></Pressable>
        </BottomSheetModal>:null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  shell: {
    flex: 1
  },
  canvas: {
    flex: 1,
    overflow: "hidden"
  },
  scrollContent: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    gap: 8,
    paddingBottom: 24
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
    marginTop: 8
  },
  group: {
    borderWidth: 0,
    overflow: "hidden"
  },
  settingRow:{minHeight:64,flexDirection:"row",alignItems:"center",gap:12,paddingVertical:12,borderBottomWidth:StyleSheet.hairlineWidth},
  row: {
    flexDirection: "row",
    alignItems: "center",
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  profileActions: {
    flexDirection: "row",
    gap: 10,
    padding: 12
  },
  inlineBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 40,
    borderWidth: 1
  },
  previewBox: {
    borderWidth: 1,
    padding: 12,
    gap: 8
  },
  previewBubble: {
    alignSelf: "flex-end",
    paddingHorizontal: 14,
    paddingVertical: 8
  },
  segRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8
  },
  segChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderWidth: 1
  },
  swatchRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8
  },
  swatchBtn: {
    alignItems: "center",
    gap: 5,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderWidth: 1,
    minWidth: 62
  },
  swatchCircle: {
    width: 22,
    height: 22,
    borderRadius: 11
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 44
  },
  capRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  stepper: {
    flexDirection: "row",
    gap: 8
  },
  stepBtn: {
    width: 44,
    height: 44,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  }
});
