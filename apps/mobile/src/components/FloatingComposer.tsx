import { BackendIcon } from "./BackendIcon";
import React,{useEffect,useRef,useState} from "react";
import {ComposerCompletion} from "../features/conversation/ComposerCompletion";
import {invocationKey,invocationLabel} from "../utils/invocationReference";
import { DeviceEventEmitter, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { ArrowUp, ChevronDown, Gauge, ListPlus, Paperclip, Plus, Square, SquarePen, X } from "lucide-react-native";
import type {ComposerAction} from "@nexus/client/queueUi";
import { BACKEND_LABELS, type AiSettingsState, type BackendKind, type ConversationExecutionContext, type FileRef,type InvocationRef,type CompletionReference } from "@nexus/client/types";
import { contextPercent, formatContextPercent } from "../utils/contextUsage";
import { useTheme } from "../theme";
import { useI18n } from "../i18n/I18nProvider";

export function FloatingComposer({
  text,
  onChangeText,
  conversationId,
  completionScope,
  hasFileScope,
  botHome,
  onSelectReference,
  fileRefs,
  invocations=[],
  onRemoveInvocation,
  artifactNames,
  onRemoveFileRef,
  onRemoveArtifact,
  onPreviewArtifact,
  onPressPlus,
  onPressSettings,
  onPasteImage,
  onSend,
  actions,
  onStop,
  settings,
  defaultModelName,
  executionContext,
  runningBackend,
  isRunning,
  editable,
  canSubmit: submissionAllowed,
  canAttach,
  bottomInset
}: {
  text: string;
  onChangeText: (value: string) => void;
  conversationId:string;
  completionScope:string|null;
  hasFileScope:boolean;
  botHome:boolean;
  onSelectReference:(reference:CompletionReference,nextText:string)=>void;
  fileRefs: FileRef[];
  invocations?:InvocationRef[];
  onRemoveInvocation:(index:number)=>void;
  artifactNames: Array<{ id: string; name: string; previewUri?: string }>;
  onRemoveFileRef: (index: number) => void;
  onRemoveArtifact: (id: string) => void;
  onPreviewArtifact?: (artifact: { id: string; name: string; previewUri: string }) => void;
  onPressPlus: () => void;
  onPressSettings: () => void;
  onPasteImage?: (payload: { fileName?: string; mimeType?: string; contentBase64?: string; error?: string }) => void;
  onSend: (action:ComposerAction) => void;
  actions:ComposerAction[];
  onStop: () => void;
  settings: AiSettingsState["effective"] | null;
  defaultModelName?: string | null;
  executionContext?: ConversationExecutionContext | null;
  runningBackend: BackendKind | null;
  isRunning: boolean;
  editable: boolean;
  canSubmit: boolean;
  canAttach: boolean;
  bottomInset: number;
}) {
  const { theme } = useTheme();
  const { t,locale } = useI18n();
  const L=(ja:string,en:string)=>locale==="ja"?ja:en;
  const { colors, radius, typography } = theme;
  const [selection,setSelection]=useState({start:0,end:0});
  const [focused,setFocused]=useState(false);
  const onPasteImageRef=useRef(onPasteImage);
  useEffect(()=>{onPasteImageRef.current=onPasteImage;},[onPasteImage]);
  useEffect(()=>{
    if(Platform.OS!=="android"||!focused||!canAttach)return;
    const sub=DeviceEventEmitter.addListener("nexusImagePaste",(payload:{fileName?:string;mimeType?:string;contentBase64?:string;error?:string})=>{
      onPasteImageRef.current?.(payload);
    });
    return()=>sub.remove();
  },[canAttach,focused]);
  const attachmentCount = fileRefs.length + invocations.length + artifactNames.length;
  const hasInput = text.trim().length > 0 || attachmentCount > 0;
  const backend = settings?.backend ?? null;
  const backendDiffersFromRunning = Boolean(isRunning && runningBackend && backend && runningBackend !== backend);
  const modelLabel = settings ? settings.model ?? defaultModelName ?? t("aiDefault") : "—";
  const effort = settings?.reasoningEffort;
  const effortLabel = effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : settings ? t("aiDefault") : "—";
  const percent = contextPercent(settings, executionContext);
  const contextLabel = formatContextPercent(percent);
  const showInlineStop = isRunning && hasInput;
  const action=actions[0];
  const canSubmit=Boolean(action&&hasInput&&submissionAllowed);
  const actionLabel=(mode:ComposerAction)=>mode==="new"?L("新規スレッド","New thread"):mode==="refresh"?L("更新","Refresh"):mode==="fork"?L("分岐する","Fork thread"):mode==="compact"?L("圧縮する","Compact"):mode==="btw"?L("横で質問","Ask aside"):mode==="queue"?L("順番に送る","Queue next"):mode==="steer"?L("今の作業に追記","Add to run"):t("composerSend");
  const stopLabel=runningBackend?`${L("今の実行を停止","Stop current run")} (${BACKEND_LABELS[runningBackend].full})`:L("今の実行を停止","Stop current run");
  const placeholder=action==="queue"?L("次の入力を準備","Prepare a follow-up"):action==="steer"?t("composerSteerPlaceholder"):t("composerPlaceholder");
  const multiline = text.includes("\n") || text.length > 42 || fileRefs.length > 0 || invocations.length>0 || artifactNames.length > 0;

  return (
    <View
      style={[
        styles.tray,
        {
          backgroundColor: colors.bg.chrome,
          paddingBottom: Math.max(8, bottomInset)
        }
      ]}
    >
      <View style={styles.settingsRow}>
        <Pressable
          onPress={onPressSettings}
          disabled={!settings}
          accessibilityRole="button"
          accessibilityLabel={settings ? `${t("aiSettings")}: ${BACKEND_LABELS[settings.backend].full}, ${t("aiModel")}: ${modelLabel}, ${t("aiEffort")}: ${effortLabel}` : t("aiSettings")}
          accessibilityState={{ disabled: !settings }}
          style={({ pressed }) => [styles.settingsButton, pressed && { backgroundColor: colors.bg.pressed, borderRadius: radius.sm }]}
        >
          {isRunning ? <View style={[styles.dot, { backgroundColor: backendDiffersFromRunning ? colors.status.attention : colors.status.running }]} /> : null}
          {backend ? <BackendIcon backend={backend} size={16} decorative /> : <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>—</Text>}
          <Text numberOfLines={1} style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "600", flexShrink: 1, minWidth: 0 }}>
            {modelLabel}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.fg.secondary, fontSize: 12, fontWeight: "500", flexShrink: 0 }}>
            {effortLabel}
          </Text>
          <ChevronDown size={14} color={colors.fg.secondary} strokeWidth={1.75} />
        </Pressable>
        <View
          accessible
          accessibilityLabel={percent === null ? t("contextUnavailable") : t("contextMeasured", { percent: contextLabel, used: executionContext!.usedTokens!, window: executionContext!.windowTokens! })}
          style={styles.contextLabel}
        >
          <Gauge size={13} color={percent !== null && percent >= 90 ? colors.status.attention : colors.fg.secondary} strokeWidth={1.75} />
          <Text style={{ color: percent !== null && percent >= 90 ? colors.status.attention : colors.fg.primary, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {contextLabel}
          </Text>
        </View>
      </View>

      <ComposerCompletion conversationId={conversationId} scope={action==="new"||action==="refresh"||action==="fork"||action==="compact"?null:completionScope} hasFileScope={hasFileScope} botHome={botHome} text={text}
        selection={selection} focused={focused} enabled={editable} onSelect={onSelectReference} onCommand={onChangeText}/>
      <View
        style={[
          styles.pill,
          {
            backgroundColor: colors.bg.raised,
            borderColor: colors.border.default,
            borderRadius: multiline ? radius.lg : radius.pill,
            ...(theme.colorScheme === "light" ? styles.pillShadow : null)
          }
        ]}
      >
        {attachmentCount > 0 ? (
          <View style={styles.attachmentBar}>
            {attachmentCount > 1 ? (
              <View
                accessible
                accessibilityLabel={L(`${attachmentCount}件添付中`, `${attachmentCount} attachments`)}
                style={[styles.countPill, { backgroundColor: colors.accent.soft, borderRadius: radius.pill }]}
              >
                <Text style={{ color: colors.accent.text, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                  {L(`${attachmentCount}件`, String(attachmentCount))}
                </Text>
              </View>
            ) : null}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flex: 1 }}
              contentContainerStyle={styles.chipRow}
            >
            {fileRefs.map((ref, idx) => {
              const name = ref.path.split("/").pop() ?? ref.path;
              const range =
                ref.startLine !== undefined
                  ? ref.endLine && ref.endLine !== ref.startLine
                    ? `:L${ref.startLine}-${ref.endLine}`
                    : `:L${ref.startLine}`
                  : "";
              return (
                <View
                  key={`${ref.rootId}:${ref.path}:${idx}`}
                  style={[
                    styles.chip,
                    { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.xs }
                  ]}
                >
                  <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: colors.accent.text, fontSize: 12, fontWeight: "500", maxWidth: 168 }}>
                    {`@${name}${ref.kind==="directory"?"/":range}`}
                  </Text>
                  <Pressable disabled={!editable} onPress={() => onRemoveFileRef(idx)} hitSlop={14} accessibilityRole="button" accessibilityLabel="Remove file reference">
                    <X size={13} color={colors.fg.muted} />
                  </Pressable>
                </View>
              );
            })}
            {invocations.map((ref,idx)=><View key={invocationKey(ref)+":"+idx}
              style={[styles.chip,{backgroundColor:colors.accent.soft,borderColor:colors.border.subtle,borderRadius:radius.xs}]}>
              <Text numberOfLines={1} style={{color:colors.accent.text,fontSize:12,fontWeight:"500",maxWidth:200}}>{invocationLabel(ref)}</Text>
              <Pressable disabled={!editable} onPress={()=>onRemoveInvocation(idx)} hitSlop={14} accessibilityRole="button" accessibilityLabel={`Remove ${invocationLabel(ref)}`}><X size={13} color={colors.fg.muted}/></Pressable>
            </View>)}
            {artifactNames.map((art) =>
              art.previewUri ? (
                <View key={art.id} style={styles.thumbWrap}>
                  <Pressable
                    onPress={() => onPreviewArtifact?.({ id: art.id, name: art.name, previewUri: art.previewUri! })}
                    accessibilityRole="imagebutton"
                    accessibilityLabel={art.name}
                    style={({ pressed }) => [
                      styles.thumbFrame,
                      {
                        borderColor: colors.border.subtle,
                        backgroundColor: colors.bg.subtle,
                        opacity: pressed ? 0.84 : 1
                      }
                    ]}
                  >
                    <Image
                      source={{ uri: art.previewUri }}
                      resizeMode="cover"
                      style={styles.thumbImage}
                      accessibilityLabel={art.name}
                    />
                  </Pressable>
                  <Pressable
                    disabled={!editable}
                    onPress={() => onRemoveArtifact(art.id)}
                    hitSlop={14}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${art.name}`}
                    style={[styles.thumbRemoveBtn, { borderColor: colors.border.subtle }]}
                  >
                    <X size={11} color="#FFFFFF" strokeWidth={2.5} />
                  </Pressable>
                </View>
              ) : (
                <View
                  key={art.id}
                  style={[
                    styles.chip,
                    { backgroundColor: colors.bg.subtle, borderColor: colors.border.subtle, borderRadius: radius.xs }
                  ]}
                >
                  <Paperclip size={12} color={colors.fg.secondary} />
                  <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: colors.fg.primary, fontSize: 12, maxWidth: 148 }}>
                    {art.name}
                  </Text>
                  <Pressable disabled={!editable} onPress={() => onRemoveArtifact(art.id)} hitSlop={14} accessibilityRole="button" accessibilityLabel="Remove attachment">
                    <X size={13} color={colors.fg.muted} />
                  </Pressable>
                </View>
              )
            )}
            </ScrollView>
          </View>
        ) : null}

        <View style={styles.inputRow}>
          <Pressable
            onPress={onPressPlus}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t("composerAttach")}
            disabled={!canAttach}
            accessibilityState={{ disabled: !canAttach }}
            style={({ pressed }) => [
              styles.iconCircle,
              pressed && { backgroundColor: colors.bg.pressed }
            ]}
          >
            <Plus size={20} color={colors.fg.secondary} strokeWidth={1.75} />
          </Pressable>

          <TextInput
            multiline
            value={text}
            onChangeText={onChangeText}
            onSelectionChange={event=>setSelection(event.nativeEvent.selection)}
            onFocus={()=>setFocused(true)}
            onBlur={()=>setFocused(false)}
            placeholder={placeholder}
            placeholderTextColor={colors.fg.muted}
            editable={editable}
            accessibilityLabel={placeholder}
            style={[
              styles.input,
              {
                color: colors.fg.primary,
                fontSize: typography.baseFontSize,
                lineHeight: Math.round(typography.baseFontSize * 1.4),
                maxHeight: Math.round(typography.baseFontSize * 1.4 * 5) + 16
              }
            ]}
          />

          {isRunning && !hasInput ? (
            <Pressable
              onPress={onStop}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={stopLabel}
              style={({ pressed }) => [
                styles.primaryCircle,
                {
                  backgroundColor: colors.status.dangerBg,
                  opacity: pressed ? 0.85 : 1
                }
              ]}
            >
              <Square size={14} color={colors.status.danger} fill={colors.status.danger} />
            </Pressable>
          ) : (
            <View style={styles.trailingActions}>
              {showInlineStop ? (
                <Pressable
                  onPress={onStop}
                  hitSlop={4}
                  accessibilityRole="button"
                  accessibilityLabel={stopLabel}
                  style={({ pressed }) => [
                    styles.primaryCircle,
                    {
                      backgroundColor: colors.status.dangerBg,
                      opacity: pressed ? 0.85 : 1
                    }
                  ]}
                >
                  <Square size={13} color={colors.status.danger} fill={colors.status.danger} />
                </Pressable>
              ) : null}
              <Pressable disabled={!canSubmit} onPress={()=>{if(action&&canSubmit)onSend(action);}}
                hitSlop={6}
                accessibilityRole="button" accessibilityLabel={action?actionLabel(action):t("composerSend")}
                accessibilityState={{disabled:!canSubmit}}
                style={({pressed})=>[styles.primaryCircle,{
                  backgroundColor:canSubmit?colors.accent.solid:colors.bg.subtle,opacity:pressed?0.85:1
                }]}>
                {action==="queue"
                  ?<ListPlus size={19} color={canSubmit?colors.fg.onAccent:colors.fg.muted} strokeWidth={2}/>
                  :action==="new"
                    ?<SquarePen size={18} color={canSubmit?colors.fg.onAccent:colors.fg.muted} strokeWidth={2}/>
                    :<ArrowUp size={20} color={canSubmit?colors.fg.onAccent:colors.fg.muted} strokeWidth={2}/>}
              </Pressable>
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  tray: {
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 6
  },
  settingsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  settingsButton: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 4
  },
  contextLabel: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingRight: 4
  },
  trailingActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3
  },
  pill: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 5,
    minHeight: 46
  },
  pillShadow: {
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2
  },
  attachmentBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 6,
    paddingBottom: 6,
    gap: 6
  },
  countPill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexShrink: 0
  },
  chipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingRight: 6
  },
  thumbWrap: {
    position: "relative",
    paddingTop: 4,
    paddingRight: 4
  },
  thumbFrame: {
    width: 60,
    height: 60,
    borderRadius: 10,
    borderWidth: 1,
    overflow: "hidden"
  },
  thumbImage: {
    width: "100%",
    height: "100%"
  },
  thumbRemoveBtn: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: "rgba(0,0,0,0.72)",
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 6
  },
  iconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center"
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingVertical: 10,
    paddingHorizontal: 4
  },
  primaryCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center"
  }
});
