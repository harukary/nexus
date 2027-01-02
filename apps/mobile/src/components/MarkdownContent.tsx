import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Check, Copy } from "lucide-react-native";
import { MONO_FONT_FAMILY, useTheme } from "../theme";
import { isHtmlPreviewLanguage } from "@nexus/client/htmlPreview";
import { isMermaidLanguage } from "@nexus/client/mermaidPreview";
import type { FileRef } from "@nexus/client/types";
import { parseThreadLink, type OpenThreadLink } from "@nexus/client/threadLink";
import { parsePageLink, type OpenPageLink } from "@nexus/client/pages";
import { HtmlPreviewCard, MermaidPreviewCard } from "./HtmlPreviewCard";
import {
  estimateTableColumnWidths,
  isFileSchemeUrl,
  isSafeExternalUrl,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  type InlineToken
} from "../utils/markdownParse";
import { sameMarkdownProps } from "../utils/markdownProps";

function fileMonogram(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return "M↓";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "TS";
  if (lower.endsWith(".js") || lower.endsWith(".jsx")) return "JS";
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) return "{}";
  if (/\.(png|jpg|jpeg|webp|gif|svg)$/.test(lower)) return "IMG";
  return "·";
}

function CodeBlockView({ language, content }: { language: string; content: string }) {
  const { theme } = useTheme();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);
  const { colors, codeSurface, radius } = theme;

  const handleCopy = async () => {
    try {
      await Clipboard.setStringAsync(content);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  const codeNode = (
    <Text
      selectable
      style={{
        fontFamily: MONO_FONT_FAMILY,
        fontSize: codeSurface.fontSize,
        lineHeight: codeSurface.lineHeight,
        color: colors.fg.primary,
        padding: codeSurface.padding
      }}
    >
      {content}
    </Text>
  );

  return (
    <View
      style={[
        styles.codeBox,
        {
          backgroundColor: colors.code.bg,
          borderColor: colors.border.subtle,
          borderRadius: radius.sm
        }
      ]}
    >
      <View style={[styles.codeBar, { borderBottomColor: colors.border.subtle }]}>
        <Text style={{ color: colors.fg.secondary, fontSize: 12, fontFamily: MONO_FONT_FAMILY }}>
          {language}
        </Text>
        <Pressable
          onPress={handleCopy}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={copied ? "Copied" : "Copy code"}
          style={styles.copyBtn}
        >
          {copied ? (
            <Check size={15} color={colors.status.success} strokeWidth={2} />
          ) : (
            <Copy size={15} color={colors.fg.secondary} strokeWidth={1.75} />
          )}
        </Pressable>
      </View>
      {codeSurface.wordBreak ? (
        codeNode
      ) : (
        <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator>
          {codeNode}
        </ScrollView>
      )}
    </View>
  );
}

/** Provided by a Thread; elsewhere a Thread link stays plain text. */
export const ThreadLinkContext = createContext<OpenThreadLink | null>(null);
/** Provided by a Thread, which knows the Project a page link belongs to. */
export const PageLinkContext = createContext<OpenPageLink | null>(null);

function MarkdownBody({
  text,
  fileRefs,
  onPressFileRef,
  relativeLink,
  compact = false,
  allowHtmlPreview = false,
  streaming = false,
  renderArtifact,
}: {
  compact?: boolean;
  allowHtmlPreview?: boolean;
  streaming?: boolean;
  text: string;
  fileRefs?: FileRef[];
  onPressFileRef?: (ref: FileRef) => void;
  relativeLink?: (target: string, inlineCode: boolean) => (() => void) | undefined;
  renderArtifact?: (artifactId: string, alt: string) => React.ReactNode;
}) {
  const { theme } = useTheme();
  const { colors, radius } = theme;
  const openThreadLink = useContext(ThreadLinkContext);
  const openPageLink = useContext(PageLinkContext);
  const [copiedInlineKey, setCopiedInlineKey] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);
  const handleCopyInline = (key: string, value: string) => {
    void Clipboard.setStringAsync(value);
    setCopiedInlineKey(key);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopiedInlineKey((current) => (current === key ? null : current));
    }, 1200);
  };
  const typography=compact?{...theme.typography,baseFontSize:Math.max(11,theme.typography.baseFontSize-1),
    bodyLineHeight:Math.max(15,theme.typography.bodyLineHeight-2),
    headings:theme.typography.headings.map(size=>Math.max(11,size-2))}:theme.typography;
  const foreground=compact?colors.fg.secondary:colors.fg.primary;
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);

  const renderTokens = (tokens: InlineToken[], keyPrefix: string, inheritedBold = false): React.ReactNode[] =>
    tokens.map((tok, idx) => {
      const key = `${keyPrefix}-${idx}`;
      if (tok.type === "text") return tok.text;
      if (tok.type === "code") {
        const onLinkPress = relativeLink?.(tok.text, true);
        const copied = copiedInlineKey === key;
        const onPress = onLinkPress ?? (() => handleCopyInline(key, tok.text));
        return (
          <Text
            key={key}
            onPress={onPress}
            accessibilityRole={onLinkPress ? "link" : "button"}
            accessibilityHint={onLinkPress ? undefined : "Tap to copy"}
            style={{
              textDecorationLine: onLinkPress ? "underline" : undefined,
              fontFamily: MONO_FONT_FAMILY,
              fontSize: Math.max(11, typography.baseFontSize - 1),
              fontWeight: inheritedBold ? "600" : "400",
              backgroundColor: copied ? colors.status.successBg : colors.code.inlineBg,
              color: onLinkPress ? colors.accent.text : copied ? colors.status.success : colors.fg.primary
            }}
          >
            {`\u00A0${tok.text}\u00A0`}
          </Text>
        );
      }
      if (tok.type === "bold") {
        return (
          <Text key={key} style={{ fontWeight: "600", color: colors.fg.primary }}>
            {renderTokens(tok.children, key, true)}
          </Text>
        );
      }
      if (tok.type === "italic") {
        return (
          <Text key={key} style={{ fontStyle: "italic" }}>
            {renderTokens(tok.children, key, inheritedBold)}
          </Text>
        );
      }
      const relativePress = relativeLink?.(tok.url, false);
      if (relativePress) {
        return (
          <Text key={key} accessibilityRole="link" onPress={relativePress} style={{ color: colors.accent.text, textDecorationLine: "underline" }}>
            {tok.label}
          </Text>
        );
      }
      const thread = openThreadLink ? parseThreadLink(tok.url) : null;
      if (thread) {
        return (
          <Text key={key} accessibilityRole="link" onPress={() => openThreadLink!(thread.conversationId, thread.messageId)} style={{ color: colors.accent.text, textDecorationLine: "underline" }}>
            {tok.label}
          </Text>
        );
      }
      const page = openPageLink ? parsePageLink(tok.url) : null;
      if (page) {
        return (
          <Text key={key} accessibilityRole="link" onPress={() => openPageLink!(page)} style={{ color: colors.accent.text, textDecorationLine: "underline" }}>
            {tok.label}
          </Text>
        );
      }
      if (isSafeExternalUrl(tok.url)) {
        return (
          <Text
            key={key}
            accessibilityRole="link"
            onPress={() => void Linking.openURL(tok.url).catch(() => {})}
            style={{ color: colors.accent.text, textDecorationLine: "underline" }}
          >
            {tok.label}
          </Text>
        );
      }
      if (isFileSchemeUrl(tok.url)) {
        const pathWithoutHash = tok.url.replace(/^file:\/\//i, "").split("#", 1)[0] ?? "";
        const matchedRef = onPressFileRef
          ? fileRefs?.find((ref) => pathWithoutHash.endsWith("/" + ref.path) || pathWithoutHash === ref.path)
          : undefined;
        return (
          <Text
            key={key}
            accessibilityRole={matchedRef ? "link" : undefined}
            onPress={matchedRef ? () => onPressFileRef!(matchedRef) : undefined}
            style={{
              fontFamily: MONO_FONT_FAMILY,
              fontSize: Math.max(11, typography.baseFontSize - 1),
              color: matchedRef ? colors.accent.text : colors.fg.primary,
              backgroundColor: colors.code.inlineBg,
              textDecorationLine: matchedRef ? "underline" : undefined
            }}
          >
            {`\u00A0${tok.label}\u00A0`}
          </Text>
        );
      }
      return tok.label;
    });

  const renderInline = (raw: string, baseStyle: object, keyPrefix: string, selectable = true) => (
    <Text selectable={selectable} style={baseStyle}>
      {renderTokens(parseInlineMarkdown(raw), keyPrefix)}
    </Text>
  );

  return (
    <View style={[styles.root,compact&&{gap:6}]}>
      {blocks.map((block, index) => {
        if (block.type === "code") {
          const language = block.language ?? "text";
          const codeView = <CodeBlockView key={index} language={language} content={block.content} />;
          if (allowHtmlPreview && isHtmlPreviewLanguage(language)) {
            return (
              <HtmlPreviewCard
                key={index}
                raw={block.content}
                streaming={streaming}
                fallback={codeView}
              />
            );
          }
          if (allowHtmlPreview && isMermaidLanguage(language)) {
            return (
              <MermaidPreviewCard
                key={index}
                raw={block.content}
                streaming={streaming}
                fallback={codeView}
                renderFallback={(reason) => (
                  <CodeBlockView
                    language={reason ? `${language} · ${reason}` : language}
                    content={block.content}
                  />
                )}
              />
            );
          }
          return codeView;
        }
        if (block.type === "hr") {
          return <View key={index} style={[styles.hr, { backgroundColor: colors.border.subtle }]} />;
        }
        if (block.type === "heading") {
          const levelIdx = Math.min(5, Math.max(0, (block.level ?? 1) - 1));
          const size = typography.headings[levelIdx] ?? typography.baseFontSize;
          return (
            <View key={index} style={{ marginTop: index === 0 ? 0 : 14, marginBottom: 4 }}>
              {renderInline(block.content, {
                fontSize: size,
                lineHeight: Math.round(size * 1.35),
                fontWeight: levelIdx <= 1 ? "700" : "600",
                color: colors.fg.primary
              }, `h${index}`)}
            </View>
          );
        }
        if (block.type === "quote") {
          return (
            <View
              key={index}
              style={{
                borderLeftWidth: 3,
                borderLeftColor: colors.border.default,
                paddingLeft: 12,
                paddingVertical: 2
              }}
            >
              {renderInline(block.content, {
                fontSize: typography.baseFontSize,
                lineHeight: typography.bodyLineHeight,
                color: colors.fg.secondary
              }, `q${index}`)}
            </View>
          );
        }
        if (block.type === "list" && block.items) {
          return (
            <View key={index} style={{ gap: 6, paddingLeft: 4 }}>
              {block.items.map((item, li) => (
                <View key={li} style={styles.listRow}>
                  <Text style={{ color: colors.fg.muted, fontSize: typography.baseFontSize, lineHeight: typography.bodyLineHeight, minWidth: item.marker === "•" ? undefined : 18 }}>
                    {item.marker}
                  </Text>
                  <View style={{ flex: 1 }}>
                    {renderInline(item.text, {
                      fontSize: typography.baseFontSize,
                      lineHeight: typography.bodyLineHeight,
                      color: foreground
                    }, `l${index}-${li}`)}
                  </View>
                </View>
              ))}
            </View>
          );
        }
        if (block.type === "table" && block.rows && block.rows.length > 0) {
          const cellFontSize = Math.max(12, typography.baseFontSize - 1);
          const colWidths = estimateTableColumnWidths(block.rows, cellFontSize);
          return (
            <ScrollView
              key={index}
              horizontal
              nestedScrollEnabled
              directionalLockEnabled
              showsHorizontalScrollIndicator
              persistentScrollbar
              keyboardShouldPersistTaps="handled"
              style={[
                styles.tableWrap,
                { borderColor: colors.border.subtle, borderRadius: radius.sm }
              ]}
            >
              <View>
                {block.rows.map((row, ri) => (
                  <View
                    key={ri}
                    style={[
                      styles.tableRow,
                      {
                        backgroundColor: ri === 0 ? colors.bg.subtle : "transparent",
                        borderBottomColor: colors.border.subtle,
                        borderBottomWidth: ri < block.rows!.length - 1 ? 1 : 0
                      }
                    ]}
                  >
                    {row.map((cell, ci) => (
                      <View key={ci} style={[styles.tableCell, { width: colWidths[ci] ?? 92 }]}>
                        {renderInline(cell, {
                          color: colors.fg.primary,
                          fontWeight: ri === 0 ? "600" : "400",
                          fontSize: cellFontSize,
                          lineHeight: Math.round(cellFontSize * 1.4)
                        }, `t${index}-${ri}-${ci}`, true)}
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            </ScrollView>
          );
        }
        if (block.type === "artifact") {
          if (!block.artifactId || !renderArtifact) return null;
          return <View key={index}>{renderArtifact(block.artifactId, block.alt ?? "")}</View>;
        }
        return (
          <View key={index}>
            {renderInline(block.content, {
              fontSize: typography.baseFontSize,
              lineHeight: typography.bodyLineHeight,
              color: foreground
            }, `p${index}`)}
          </View>
        );
      })}

      {fileRefs && fileRefs.length > 0 ? (
        <View style={styles.refStrip}>
          {fileRefs.map((ref, idx) => {
            const lineLabel =
              ref.startLine !== undefined
                ? ref.endLine && ref.endLine !== ref.startLine
                  ? `:L${ref.startLine}–${ref.endLine}`
                  : `:L${ref.startLine}`
                : "";
            const baseName = ref.path.split("/").pop() ?? ref.path;
            return (
              <Pressable
                key={`${ref.rootId}:${ref.path}:${idx}`}
                onPress={() => onPressFileRef?.(ref)}
                accessibilityRole="link"
                accessibilityLabel={`Open ${ref.path}${lineLabel}`}
                style={({ pressed }) => [
                  styles.fileRefChip,
                  {
                    backgroundColor: pressed ? colors.bg.pressed : colors.bg.subtle,
                    borderColor: colors.border.subtle,
                    borderRadius: radius.xs
                  }
                ]}
              >
                <Text style={{ fontFamily: MONO_FONT_FAMILY, fontSize: 11, color: colors.fg.muted }}>
                  {fileMonogram(ref.path)}
                </Text>
                <Text style={{ color: colors.accent.text, fontSize: 13, fontWeight: "500" }}>
                  {baseName}
                  {lineLabel}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/** One memoized type for streaming and finished rows, so completing never remounts. */
export const MarkdownContent = React.memo(MarkdownBody, sameMarkdownProps);

const styles = StyleSheet.create({
  root: {
    gap: 10
  },
  hr: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4
  },
  codeBox: {
    borderWidth: 1,
    overflow: "hidden"
  },
  codeBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: 1
  },
  copyBtn: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center"
  },
  listRow: {
    flexDirection: "row",
    gap: 8,
    alignItems: "flex-start"
  },
  tableWrap: {
    borderWidth: 1
  },
  tableRow: {
    flexDirection: "row"
  },
  tableCell: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    minWidth: 92
  },
  refStrip: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 4
  },
  fileRefChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1
  }
});
