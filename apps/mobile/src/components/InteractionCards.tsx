import React, { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { AlertCircle, Check, CheckSquare, Circle, Square } from "lucide-react-native";
import type { ApprovalInteraction, QuestionInteraction } from "@nexus/client/types";
import { approvalAnswer, approvalCapabilities, approvalTitle, declineLabel, rememberNotice, type ApprovalAnswer } from "@nexus/client/approvalView";
import { MONO_FONT_FAMILY, useTheme } from "../theme";
import { useI18n } from "../i18n/I18nProvider";
import { StatusBadge } from "./StatusBadge";

export function ApprovalCard({
  approvals,
  onResolve,
  busy
}: {
  /** One request, or the requests the provider declines together. */
  approvals: ApprovalInteraction[];
  onResolve: (requestId: string, answer: ApprovalAnswer) => Promise<void>;
  busy: boolean;
}) {
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const L = (ja: string, en: string) => locale === "ja" ? ja : en;
  const { colors, radius } = theme;
  const [sending, setSending] = useState<string | null>(null);
  const [panel, setPanel] = useState<"message" | "remember" | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => { if (!busy) setSending(null); }, [busy]);
  const first = approvals[0]!;
  const capabilities = approvalCapabilities(first);
  const count = approvals.length;
  const resolved = first.actionable === false || first.status !== "pending";
  const barColor = first.status === "accepted" ? colors.status.success
    : first.status === "declined" ? colors.status.neutral : colors.status.attention;
  const statusLabel = first.status === "uncertain" && first.attemptedDecision
    ? `Uncertain · ${first.attemptedDecision === "accept" ? t("allowOnce") : t("deny")}`
    : ({ accepted: "Accepted", declined: "Declined", cancelled: "Cancelled", timed_out: "Timed out",
        timing_out: "Timing out…", forwarding: "Sending…", uncertain: "Uncertain" } as Record<string, string>)[first.status] ?? first.status;
  const locked = busy || sending !== null;
  const send = async (key: string, ids: string[], answer: ApprovalAnswer) => {
    setSending(key);
    try { for (const id of ids) await onResolve(id, answer); }
    catch { /* the caller has reported it; remaining requests stay pending */ }
    finally { setSending(null); }
  };
  const button = (key: string, label: string, press: () => void, primary: boolean) => (
    <Pressable
      key={key}
      disabled={locked}
      onPress={press}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: locked, busy: sending === key }}
      style={({ pressed }) => [styles.actionBtn, { borderRadius: radius.sm, opacity: locked && sending !== key ? 0.45 : 1 },
        primary ? { backgroundColor: colors.accent.solid }
          : { borderWidth: 1, borderColor: colors.border.default, backgroundColor: pressed ? colors.bg.pressed : "transparent" }]}
    >
      {sending === key
        ? <ActivityIndicator size="small" color={primary ? colors.fg.onAccent : colors.fg.primary} />
        : <Text style={{ color: primary ? colors.fg.onAccent : colors.fg.primary, fontWeight: "600", fontSize: 14 }}>{label}</Text>}
    </Pressable>
  );
  const link = (label: string, press: () => void, expanded?: boolean) => (
    <Pressable key={label} disabled={locked} onPress={press} accessibilityRole="button"
      accessibilityState={{ disabled: locked, ...(expanded === undefined ? {} : { expanded }) }}
      style={{ minHeight: 44, justifyContent: "center" }}>
      <Text style={{ color: colors.accent.solid, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
  const mono = { fontFamily: MONO_FONT_FAMILY };
  const ids = approvals.map(item => item.id);

  return (
    <View style={[styles.card, { backgroundColor: colors.bg.raised, borderColor: colors.border.default, borderRadius: radius.md }]}>
      <View style={[styles.leftBar, { backgroundColor: barColor }]} />
      <View style={styles.cardInner}>
        <View style={styles.cardHeader}>
          <AlertCircle size={16} color={barColor} strokeWidth={1.75} />
          <Text style={[styles.cardTitle, { color: colors.fg.primary }]}>{approvalTitle(first, count, L)}</Text>
        </View>

        {approvals.map(item => (
          <View key={item.id} style={[styles.detailBlock, { backgroundColor: colors.code.bg, borderRadius: radius.sm }]}>
            {item.command ? <Text selectable style={[styles.detailLine, mono, { color: colors.fg.primary }]}>{item.command}</Text> : null}
            {item.detail ? <Text selectable style={[styles.detailLine, mono, { color: colors.fg.primary }]}>{item.detail}</Text> : null}
            {item.resources?.length ? <Text selectable style={[styles.detailLine, mono, { color: item.command ? colors.fg.secondary : colors.fg.primary }]}>{item.resources.join("\n")}</Text> : null}
            {item.files.length > 0 ? <Text selectable style={[styles.detailLine, mono, { color: colors.fg.secondary }]}>{item.files.join(", ")}</Text> : null}
            {item.cwd ? <Text selectable style={[styles.detailLine, mono, { color: colors.fg.secondary }]}>{`cwd: ${item.cwd}`}</Text> : null}
            {item.reason ? <Text selectable style={[styles.detailLine, { color: colors.fg.secondary }]}>{item.reason}</Text> : null}
            {!item.command && !item.detail && !item.resources?.length && !item.files.length && !item.reason
              ? <Text style={[styles.detailLine, { color: colors.fg.muted }]}>{L("詳細はありません", "No details provided")}</Text> : null}
            {count > 1 && !resolved ? button(item.id, t("allowOnce"), () => { void send(item.id, [item.id], approvalAnswer("accept")); }, false) : null}
          </View>
        ))}

        {resolved ? (
          <View>
            <StatusBadge kind={first.status === "accepted" ? "success" : first.status === "uncertain" ? "uncertain" : "neutral"} label={statusLabel} />
            {first.status === "uncertain" ? <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{t("approvalOutcomeUncertain")}</Text> : null}
          </View>
        ) : (
          <>
            <View style={styles.actionRow}>
              {/* A grouped provider cascades this one rejection to the rest. */}
              {button("decline", declineLabel(capabilities, count, L), () => { void send("decline", [first.id], approvalAnswer("decline")); }, false)}
              {capabilities.actions.includes("accept")
                ? button("accept", count > 1 ? L("すべて許可", "Allow all") : t("allowOnce"), () => { void send("accept", ids, approvalAnswer("accept")); }, true)
                : null}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 16 }}>
              {capabilities.message ? link(L("指示を伝えて続行", "Deny with instructions"), () => setPanel(panel === "message" ? null : "message"), panel === "message") : null}
              {capabilities.actions.includes("accept_always")
                ? link(L("今後も許可", "Allow from now on"), () => setPanel(panel === "remember" ? null : "remember"), panel === "remember") : null}
              {capabilities.actions.includes("interrupt")
                ? link(L("中断", "Stop the turn"), () => { void send("interrupt", [first.id], approvalAnswer("interrupt")); }) : null}
            </View>
            {panel === "message" ? (
              <View style={{ gap: 8 }}>
                <TextInput multiline value={message} onChangeText={setMessage}
                  accessibilityLabel={L("代わりの指示", "Instructions instead")}
                  placeholder={L("代わりにどうするか", "What to do instead")} placeholderTextColor={colors.fg.muted}
                  style={{ color: colors.fg.primary, borderWidth: 1, borderColor: colors.border.default, borderRadius: radius.sm, padding: 8, minHeight: 64 }} />
                {message.trim() ? button("message", L("拒否して指示を送る", "Deny and send"), () => { void send("message", [first.id], approvalAnswer("decline", message.trim())); }, true) : null}
              </View>
            ) : null}
            {panel === "remember" ? (
              <View style={{ gap: 8 }}>
                <Text selectable style={{ color: colors.fg.secondary, fontSize: 12 }}>{rememberNotice(capabilities, L)}</Text>
                {button("remember", L("この範囲を許可する", "Allow this scope"), () => { void send("remember", [first.id], approvalAnswer("accept_always")); }, true)}
              </View>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

export function QuestionCard({
  question,
  onSubmit,
  busy
}: {
  question: QuestionInteraction;
  onSubmit: (requestId: string, expectedRevision: number, answers: string[][]) => Promise<void>;
  busy: boolean;
}) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const { colors, radius } = theme;
  const [selections, setSelections] = useState<string[][]>(() =>
    question.prompts.map((_, i) => question.answers[i] ?? [])
  );
  const [customInputs, setCustomInputs] = useState<Record<number, string>>({});
  const editable=question.actionable!==false&&question.status==="open";
  const questionStatusLabel = ({
    resolved: "Answered",
    cancelled: "Cancelled",
    forwarding: "Sending…",
    uncertain: "Uncertain"
  } as Record<string, string>)[question.status] ?? question.status;
  if(!editable)return (
    <View style={[styles.card,{backgroundColor:colors.bg.raised,borderColor:colors.border.default,borderRadius:radius.md}]}>
      <View style={styles.cardInner}>
        <StatusBadge kind={question.status==="resolved"?"success":question.status==="uncertain"?"uncertain":"neutral"} label={questionStatusLabel}/>
        {question.prompts.map((prompt,index)=>(
          <View key={prompt.id} style={{gap:4}}>
            <Text selectable style={{color:colors.fg.primary,fontSize:theme.typography.baseFontSize}}>{prompt.question}</Text>
            <Text selectable style={{color:colors.fg.secondary,fontSize:14}}>{question.answers[index]?.join(", ")||"—"}</Text>
          </View>
        ))}
      </View>
    </View>
  );

  const toggleOption = (promptIndex: number, label: string, multiple: boolean) => {
    setSelections((prev) => {
      const next = [...prev];
      const current = next[promptIndex] ?? [];
      if (multiple) {
        next[promptIndex] = current.includes(label)
          ? current.filter((v) => v !== label)
          : [...current, label];
      } else {
        next[promptIndex] = [label];
        setCustomInputs((old) => (old[promptIndex] ? { ...old, [promptIndex]: "" } : old));
      }
      return next;
    });
  };

  const canSubmit = question.prompts.every((prompt, idx) => {
    const sel = selections[idx] ?? [];
    const custom = (customInputs[idx] ?? "").trim();
    return sel.length > 0 || (prompt.custom && custom.length > 0);
  });

  const handleSubmit = () => {
    const finalAnswers = question.prompts.map((prompt, idx) => {
      const sel = [...(selections[idx] ?? [])];
      const custom = (customInputs[idx] ?? "").trim();
      if (prompt.custom && custom) {
        if (!prompt.multiple) return [custom];
        if (!sel.includes(custom)) sel.push(custom);
      }
      return sel;
    });
    void onSubmit(question.id, question.revision, finalAnswers);
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.bg.raised,
          borderColor: colors.border.default,
          borderRadius: radius.md
        }
      ]}
    >
      <View style={[styles.leftBar, { backgroundColor: colors.status.attention }]} />
      <View style={styles.cardInner}>
        {question.prompts.map((prompt, pIdx) => {
          const selected = selections[pIdx] ?? [];
          return (
            <View key={prompt.id} style={{ gap: 8 }}>
              <Text style={{ color: colors.fg.secondary, fontSize: 12, fontWeight: "600" }}>
                {`${pIdx + 1} / ${question.prompts.length} · ${prompt.header}`}
              </Text>
              <Text style={{ color: colors.fg.primary, fontSize: theme.typography.baseFontSize, fontWeight: "500" }}>
                {prompt.question}
              </Text>
              <View style={{ gap: 6 }}>
                {prompt.options.map((opt) => {
                  const isSelected = selected.includes(opt.label);
                  return (
                    <Pressable
                      key={opt.id}
                      onPress={() => toggleOption(pIdx, opt.label, prompt.multiple)}
                      accessibilityRole={prompt.multiple ? "checkbox" : "radio"}
                      accessibilityState={{ checked: isSelected }}
                      style={[
                        styles.optionRow,
                        {
                          borderColor: isSelected ? colors.accent.border : colors.border.subtle,
                          backgroundColor: isSelected ? colors.accent.soft : colors.bg.subtle,
                          borderRadius: radius.sm
                        }
                      ]}
                    >
                      {prompt.multiple ? (
                        isSelected ? (
                          <CheckSquare size={18} color={colors.accent.text} strokeWidth={1.75} />
                        ) : (
                          <Square size={18} color={colors.fg.muted} strokeWidth={1.75} />
                        )
                      ) : isSelected ? (
                        <Check size={18} color={colors.accent.text} strokeWidth={2} />
                      ) : (
                        <Circle size={18} color={colors.fg.muted} strokeWidth={1.75} />
                      )}
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: colors.fg.primary, fontSize: 14, fontWeight: "500" }}>
                          {opt.label}
                        </Text>
                        {opt.description ? (
                          <Text style={{ color: colors.fg.secondary, fontSize: 12 }}>{opt.description}</Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
                {prompt.custom ? (
                  <TextInput
                    multiline
                    value={customInputs[pIdx] ?? ""}
                    onChangeText={(txt) => {
                      setCustomInputs((prev) => ({ ...prev, [pIdx]: txt }));
                      if (!prompt.multiple && txt.trim()) {
                        setSelections((prev) => {
                          if (!(prev[pIdx]?.length)) return prev;
                          const next = [...prev];
                          next[pIdx] = [];
                          return next;
                        });
                      }
                    }}
                    placeholder="Other..."
                    accessibilityLabel={`${prompt.header}: Other`}
                    placeholderTextColor={colors.fg.muted}
                      style={[
                        styles.customInput,
                        {
                          color: colors.fg.primary,
                          borderColor: (customInputs[pIdx] ?? "").trim() ? colors.accent.border : colors.border.default,
                          backgroundColor: (customInputs[pIdx] ?? "").trim() ? colors.accent.soft : colors.bg.canvas,
                          borderRadius: radius.sm
                        }
                      ]}
                  />
                ) : null}
              </View>
            </View>
          );
        })}

        <Pressable
          disabled={busy || !canSubmit}
          onPress={handleSubmit}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy || !canSubmit, busy }}
          style={({ pressed }) => [
            styles.submitBtn,
            {
              backgroundColor: colors.accent.solid,
              borderRadius: radius.sm,
              opacity: !canSubmit && !busy ? 0.45 : pressed ? 0.85 : 1
            }
          ]}
        >
          {busy
            ? <ActivityIndicator size="small" color={colors.fg.onAccent} />
            : <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 14 }}>
                {t("submitAnswers")}
              </Text>}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: "row",
    borderWidth: 1,
    overflow: "hidden",
    marginVertical: 6
  },
  leftBar: {
    width: 3
  },
  cardInner: {
    flex: 1,
    padding: 14,
    gap: 10
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: "600",
    flex: 1
  },
  detailBlock: {
    padding: 10,
    gap: 4
  },
  detailLine: {
    fontSize: 12,
    lineHeight: 18
  },
  actionRow: {
    flexDirection: "row",
    gap: 12
  },
  actionBtn: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center"
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 10,
    minHeight: 44,
    borderWidth: 1
  },
  customInput: {
    borderWidth: 1,
    padding: 10,
    minHeight: 48,
    fontSize: 14
  },
  submitBtn: {
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4
  }
});
