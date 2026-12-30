import React, { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import * as Clipboard from "expo-clipboard";
import { Check, Code2, Copy, Eye, Maximize2, X } from "lucide-react-native";
import {
  buildSandboxedHtmlDocument,
  isAllowedStaticPreviewUrl,
  MAX_INLINE_PREVIEW_HEIGHT,
  parseHtmlPreview,
  type HtmlPreviewTheme,
} from "@nexus/client/htmlPreview";
import {
  formatMermaidFallbackReason,
  renderMermaidPreview,
} from "@nexus/client/mermaidPreview";
import { MONO_FONT_FAMILY, useTheme } from "../theme";

const SOURCE_MAX_HEIGHT = 560;
// Injected by the app; the document CSP still blocks every script in the preview itself.
const MEASURE_SCRIPT = `(function(){var width;function send(){if(innerWidth===width)return;width=innerWidth;window.ReactNativeWebView.postMessage(String(Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height,document.body.scrollHeight))));}addEventListener("resize",send);send();})();true;`;
// Keeps a remounted list row at its measured height instead of jumping.
const measuredHeights = new Map<string, number>();

function SandboxedPreviewCard({
  raw,
  title,
  badge,
  height,
  srcDoc,
  streaming,
  streamingLabel,
}: {
  raw: string;
  title: string;
  badge: string;
  height: number;
  srcDoc: string;
  streaming: boolean;
  streamingLabel: string;
}) {
  const { theme } = useTheme();
  const { colors, codeSurface, radius } = theme;

  const [showSource, setShowSource] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);

  const [measured, setMeasured] = useState<{ doc: string; height: number } | null>(null);
  const inlineHeight = (measured?.doc === srcDoc ? measured.height : measuredHeights.get(srcDoc)) ?? height;

  const handleCopy = async () => {
    try {
      await Clipboard.setStringAsync(raw);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  const openExpanded = () => {
    setModalMode(showSource ? "source" : "preview");
    setModalOpen(true);
  };

  const renderWebView = (inline: boolean) => (
    <WebView
      style={[
        styles.webview,
        inline ? { height: inlineHeight } : { flex: 1 },
        { backgroundColor: colors.bg.canvas },
      ]}
      source={{ html: srcDoc, baseUrl: "about:blank" }}
      originWhitelist={["about:blank"]}
      onShouldStartLoadWithRequest={(req) => isAllowedStaticPreviewUrl(req.url)}
      javaScriptEnabled={inline}
      injectedJavaScript={inline ? MEASURE_SCRIPT : undefined}
      onMessage={inline ? (event: WebViewMessageEvent): void => {
        const next = Math.min(Number(event.nativeEvent.data), MAX_INLINE_PREVIEW_HEIGHT);
        if (!(next > 0)) return;
        measuredHeights.set(srcDoc, next);
        setMeasured({ doc: srcDoc, height: next });
      } : undefined}
      scrollEnabled={!inline}
      domStorageEnabled={false}
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      allowsLinkPreview={false}
      incognito
      mixedContentMode="never"
      setSupportMultipleWindows={false}
      nestedScrollEnabled={!inline}
      overScrollMode={inline ? "never" : "always"}
      showsVerticalScrollIndicator={!inline}
    />
  );

  const sourceText = (
    <Text
      selectable
      style={{
        fontFamily: MONO_FONT_FAMILY,
        fontSize: codeSurface.fontSize,
        lineHeight: codeSurface.lineHeight,
        color: colors.fg.primary,
        padding: codeSurface.padding,
      }}
    >
      {raw}
    </Text>
  );

  const renderSourceBlock = () => (
    <ScrollView
      nestedScrollEnabled
      showsVerticalScrollIndicator
      style={[styles.sourceScroll, { flex: 1, backgroundColor: colors.code.bg }]}
    >
      <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator>
        {sourceText}
      </ScrollView>
    </ScrollView>
  );

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.bg.canvas,
          borderColor: colors.border.default,
          borderRadius: radius.md,
        },
      ]}
    >
      <View
        style={[
          styles.header,
          {
            backgroundColor: colors.bg.raised,
            borderBottomColor: colors.border.subtle,
          },
        ]}
      >
        <View style={styles.heading}>
          <Text
            numberOfLines={1}
            style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "600", flexShrink: 1 }}
          >
            {title}
          </Text>
          <View
            style={[
              styles.badge,
              {
                borderColor: colors.border.subtle,
                backgroundColor: colors.bg.subtle,
                borderRadius: radius.pill,
              },
            ]}
          >
            <Text style={{ color: colors.fg.muted, fontSize: 10, fontWeight: "600" }}>
              {badge}
            </Text>
          </View>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            onPress={() => setShowSource((prev) => !prev)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={showSource ? "Show preview" : "Show source"}
            style={({ pressed }) => [
              styles.iconBtn,
              { backgroundColor: pressed ? colors.bg.pressed : "transparent", borderRadius: radius.sm },
            ]}
          >
            {showSource ? (
              <Eye size={15} color={colors.fg.primary} strokeWidth={1.75} />
            ) : (
              <Code2 size={15} color={colors.fg.secondary} strokeWidth={1.75} />
            )}
          </Pressable>

          <Pressable
            disabled={streaming}
            onPress={openExpanded}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`Expand preview: ${title}`}
            style={({ pressed }) => [
              styles.iconBtn,
              {
                backgroundColor: pressed ? colors.bg.pressed : "transparent",
                borderRadius: radius.sm,
                opacity: streaming ? 0.4 : 1,
              },
            ]}
          >
            <Maximize2 size={14} color={colors.fg.secondary} strokeWidth={1.75} />
          </Pressable>

          <Pressable
            onPress={handleCopy}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={copied ? "Copied" : "Copy preview source"}
            style={({ pressed }) => [
              styles.iconBtn,
              { backgroundColor: pressed ? colors.bg.pressed : "transparent", borderRadius: radius.sm },
            ]}
          >
            {copied ? (
              <Check size={15} color={colors.status.success} strokeWidth={2} />
            ) : (
              <Copy size={14} color={colors.fg.secondary} strokeWidth={1.75} />
            )}
          </Pressable>
        </View>
      </View>

      {streaming ? (
        <View style={[styles.placeholder, { height: Math.min(inlineHeight, 120) }]}>
          <Text style={{ color: colors.fg.muted, fontSize: 12 }}>
            {streamingLabel}
          </Text>
        </View>
      ) : (
        // Inline content takes no touches, so the conversation keeps scrolling; a tap expands it.
        <Pressable accessible={false} onPress={openExpanded}>
          <View pointerEvents="none">
            {showSource
              ? <View style={[styles.sourceScroll, { maxHeight: Math.min(inlineHeight, SOURCE_MAX_HEIGHT), backgroundColor: colors.code.bg }]}>{sourceText}</View>
              : renderWebView(true)}
          </View>
        </Pressable>
      )}

      <Modal
        visible={modalOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setModalOpen(false)}
      >
        <SafeAreaView
          edges={["top", "bottom", "left", "right"]}
          style={[styles.modalRoot, { backgroundColor: colors.bg.canvas }]}
        >
          <View
            style={[
              styles.modalHeader,
              {
                backgroundColor: colors.bg.chrome,
                borderBottomColor: colors.border.subtle,
              },
            ]}
          >
            <View style={styles.heading}>
              <Text
                numberOfLines={1}
                style={{ color: colors.fg.primary, fontSize: 15, fontWeight: "600", flexShrink: 1 }}
              >
                {title}
              </Text>
              <View
                style={[
                  styles.badge,
                  {
                    borderColor: colors.border.subtle,
                    backgroundColor: colors.bg.subtle,
                    borderRadius: radius.pill,
                  },
                ]}
              >
                <Text style={{ color: colors.fg.muted, fontSize: 11, fontWeight: "500" }}>
                  {badge}
                </Text>
              </View>
            </View>
            <View style={styles.modalActions}>
              <Pressable
                onPress={() => setModalMode((m) => (m === "preview" ? "source" : "preview"))}
                accessibilityRole="button"
                accessibilityLabel={modalMode === "preview" ? "Show source" : "Show preview"}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    borderColor: colors.border.default,
                    backgroundColor: pressed ? colors.bg.pressed : "transparent",
                    borderRadius: radius.sm,
                  },
                ]}
              >
                {modalMode === "preview" ? (
                  <Code2 size={14} color={colors.fg.primary} strokeWidth={1.75} />
                ) : (
                  <Eye size={14} color={colors.fg.primary} strokeWidth={1.75} />
                )}
                <Text style={{ color: colors.fg.primary, fontSize: 13, fontWeight: "500" }}>
                  {modalMode === "preview" ? "Source" : "Preview"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setModalOpen(false)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Close preview"
                style={styles.iconBtn}
              >
                <X size={20} color={colors.fg.primary} strokeWidth={2} />
              </Pressable>
            </View>
          </View>

          {modalMode === "source" ? renderSourceBlock() : renderWebView(false)}
        </SafeAreaView>
      </Modal>
    </View>
  );
}

export function HtmlPreviewCard({
  raw,
  streaming = false,
  fallback,
}: {
  raw: string;
  streaming?: boolean;
  fallback: React.ReactNode;
}) {
  const { theme } = useTheme();
  const previewTheme: HtmlPreviewTheme = theme.colorScheme === "dark" ? "dark" : "light";

  const parsed = useMemo(() => parseHtmlPreview(raw), [raw]);
  const srcDoc = useMemo(() => {
    if (!parsed.ok) return "";
    return buildSandboxedHtmlDocument(parsed.value.html, previewTheme);
  }, [parsed, previewTheme]);

  if (!parsed.ok) {
    return <>{fallback}</>;
  }

  return (
    <SandboxedPreviewCard
      raw={raw}
      title={parsed.value.title}
      badge={parsed.value.isSvgOnly ? "SVG" : "HTML"}
      height={parsed.value.height}
      srcDoc={srcDoc}
      streaming={streaming}
      streamingLabel="Generating visual preview…"
    />
  );
}

export function MermaidPreviewCard({
  raw,
  streaming = false,
  fallback,
  renderFallback,
}: {
  raw: string;
  streaming?: boolean;
  fallback: React.ReactNode;
  renderFallback?: (reason: string) => React.ReactNode;
}) {
  const { theme } = useTheme();
  const previewTheme: HtmlPreviewTheme = theme.colorScheme === "dark" ? "dark" : "light";

  const parsed = useMemo(() => (streaming ? null : renderMermaidPreview(raw)), [raw, streaming]);
  const srcDoc = useMemo(() => {
    if (!parsed || !parsed.ok) return "";
    return buildSandboxedHtmlDocument(parsed.value.svg, previewTheme);
  }, [parsed, previewTheme]);

  if (streaming) {
    return (
      <SandboxedPreviewCard
        raw={raw}
        title="Mermaid diagram"
        badge="Mermaid"
        height={120}
        srcDoc=""
        streaming
        streamingLabel="Generating Mermaid diagram…"
      />
    );
  }

  if (!parsed || !parsed.ok) {
    const reason = parsed ? formatMermaidFallbackReason(parsed.error) : "";
    return <>{renderFallback ? renderFallback(reason) : fallback}</>;
  }

  return (
    <SandboxedPreviewCard
      raw={raw}
      title={parsed.value.title}
      badge="Mermaid"
      height={parsed.value.height}
      srcDoc={srcDoc}
      streaming={false}
      streamingLabel="Generating Mermaid diagram…"
    />
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingLeft: 12,
    paddingRight: 6,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  badge: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
  iconBtn: {
    width: 30,
    height: 30,
    alignItems: "center",
    justifyContent: "center",
  },
  placeholder: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  sourceScroll: {
    width: "100%",
    overflow: "hidden",
  },
  modalRoot: {
    flex: 1,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  modalActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  webview: {
    width: "100%",
  },
});
