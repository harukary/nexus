import React, { useRef, useState } from "react";
import { ActivityIndicator, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CameraView, useCameraPermissions } from "expo-camera";
import { AlertCircle, QrCode, Server } from "lucide-react-native";
import { useRouter } from "expo-router";
import { NexusApiError } from "@nexus/client/client";
import type { PairingQrPayload } from "@nexus/client/types";
import { parsePairingQrPayload, useAuth } from "../../state/authStore";
import { ASCII_INPUT_PROPS, KeyboardAvoidingScreen, URL_INPUT_PROPS, useKeyboardVisible } from "../../components/keyboard";
import { useTheme } from "../../theme";
import { useI18n } from "../../i18n/I18nProvider";
import { openSitePage } from "../../utils/siteLinks";
import { MONO_FONT_FAMILY } from "../../theme/typography";

export function PairingScreen() {
  const router = useRouter();
  const keyboardVisible = useKeyboardVisible();
  const { pairAndSave, status } = useAuth();
  const { theme } = useTheme();
  const { t, locale } = useI18n();
  const { colors, radius } = theme;

  const [permission, requestPermission] = useCameraPermissions();
  const [mode, setMode] = useState<"choice" | "scan" | "manual" | "confirm">("choice");
  const [confirmOriginMode, setConfirmOriginMode] = useState<"choice" | "manual">("choice");
  const scannedRef = useRef(false);
  const [origin, setOrigin] = useState("");
  const [serverId, setServerId] = useState("");
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(Platform.OS === "ios" ? "iPhone" : "Android");
  const [pendingPayload, setPendingPayload] = useState<PairingQrPayload | null>(null);
  const [errorInfo, setErrorInfo] = useState<{ title: string; hint: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const classifyError = (err: unknown): { title: string; hint: string } => {
    if (err instanceof NexusApiError) {
      if (err.code === "pair_code_expired") {
        return { title: "Pairing code expired", hint: "Run `nexusctl pair` on your host to generate a fresh 5-minute code." };
      }
      if (err.code === "pair_code_used" || err.code === "pair_code_invalid") {
        return { title: "Invalid or already used code", hint: "Generate a new one-time code with `nexusctl pair`." };
      }
      if (err.code === "server_id_mismatch") {
        return { title: "Server identity mismatch", hint: "Verify you are connecting to the exact host shown in `nexusctl pair`." };
      }
      if (err.kind === "tls") {
        return { title: "TLS / HTTPS verification failed", hint: "Ensure Tailscale MagicDNS & HTTPS certificates are enabled on your tailnet." };
      }
      if (err.kind === "network") {
        return { title: "Cannot reach Nexus host", hint: "Check that Tailscale is connected on both host and phone, and Nexus is running." };
      }
      return { title: err.message, hint: "Verify host status and try again." };
    }
    return { title: "Connection failed", hint: err instanceof Error ? err.message : String(err) };
  };

  const handleQrScanned = (raw: string) => {
    if (scannedRef.current) return;
    scannedRef.current = true;
    const parsed = parsePairingQrPayload(raw);
    if (!parsed) {
      setErrorInfo({
        title: "Invalid QR payload",
        hint: "Scan the JSON QR produced by `nexusctl pair`. URLs with tokens are not accepted."
      });
      setMode("choice");
      return;
    }
    setErrorInfo(null);
    setPendingPayload(parsed);
    setOrigin(parsed.origin);
    setServerId(parsed.serverId);
    setCode(parsed.code);
    setConfirmOriginMode("choice");
    setMode("confirm");
  };

  const handleManualReview = () => {
    const trimmed = code.trim();
    // Allow pasting full QR payload JSON into manual code box too.
    const maybeQr = parsePairingQrPayload(trimmed);
    if (maybeQr) {
      setPendingPayload(maybeQr);
      setOrigin(maybeQr.origin);
      setServerId(maybeQr.serverId);
      setCode(maybeQr.code);
      setErrorInfo(null);
      setConfirmOriginMode("manual");
      setMode("confirm");
      return;
    }
    if (!origin.trim() || !serverId.trim() || !trimmed) {
      setErrorInfo({
        title: "Missing connection fields",
        hint: "Enter the HTTPS origin, Server ID, and one-time code from `nexusctl pair`."
      });
      return;
    }
    setErrorInfo(null);
    setPendingPayload({
      v: 1,
      type: "nexus-pair",
      origin: origin.trim().replace(/\/+$/, ""),
      serverId: serverId.trim(),
      code: trimmed
    });
    setConfirmOriginMode("manual");
    setMode("confirm");
  };

  const handleConfirmPair = async () => {
    if (!pendingPayload) return;
    setSubmitting(true);
    setErrorInfo(null);
    try {
      await pairAndSave({
        origin: pendingPayload.origin,
        serverId: pendingPayload.serverId,
        code: pendingPayload.code,
        deviceName: deviceName.trim() || "Mobile"
      });
      router.replace("/(tabs)");
    } catch (err) {
      setErrorInfo(classifyError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <KeyboardAvoidingScreen style={[styles.safe, { backgroundColor: colors.bg.canvas }]}>
      <SafeAreaView style={styles.safe} edges={keyboardVisible ? ["top", "left", "right"] : undefined}>
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        <View style={styles.cardWrap}>
          <View style={styles.brand}>
            <View style={styles.brandLockup}>
              <Image source={require("../../../assets/icon.png")} style={styles.brandIcon} accessible={false} />
              <Text style={[styles.brandName, { color: colors.fg.primary }]}>{t("appName")}</Text>
            </View>
            <Text style={[styles.tagline, { color: colors.fg.secondary }]}>{t("appTagline")}</Text>
          </View>

          {status === "revoked" ? (
            <View
              style={[
                styles.errorCard,
                {
                  backgroundColor: colors.status.dangerBg,
                  borderColor: colors.border.default,
                  borderLeftColor: colors.status.danger,
                  borderRadius: radius.md
                }
              ]}
            >
              <AlertCircle size={18} color={colors.status.danger} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: colors.status.danger, fontWeight: "600", fontSize: 14 }}>
                  {t("deviceRevoked")}
                </Text>
                <Text style={{ color: colors.fg.secondary, fontSize: 13 }}>
                  Run `nexusctl pair` on your host to pair this device again.
                </Text>
              </View>
            </View>
          ) : null}

          {errorInfo ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.errorCard,
                {
                  backgroundColor: colors.status.dangerBg,
                  borderColor: colors.border.default,
                  borderLeftColor: colors.status.danger,
                  borderRadius: radius.md
                }
              ]}
            >
              <AlertCircle size={18} color={colors.status.danger} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: colors.status.danger, fontWeight: "600", fontSize: 14 }}>
                  {errorInfo.title}
                </Text>
                <Text style={{ color: colors.fg.secondary, fontSize: 13 }}>{errorInfo.hint}</Text>
              </View>
            </View>
          ) : null}

          {mode === "choice" ? (
            <View style={styles.actions}>
              <Pressable
                onPress={async () => {
                  setErrorInfo(null);
                  if (!permission?.granted) {
                    const res = await requestPermission();
                    if (!res.granted) {
                      setErrorInfo({
                        title: "Camera permission required",
                        hint: "Allow camera access to scan the QR code, or use Connect manually."
                      });
                      return;
                    }
                  }
                  scannedRef.current = false;
                  setMode("scan");
                }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.primaryCta,
                  {
                    backgroundColor: colors.accent.solid,
                    borderRadius: radius.pill,
                    opacity: pressed ? 0.85 : 1
                  }
                ]}
              >
                <QrCode size={18} color={colors.fg.onAccent} strokeWidth={1.75} />
                <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 15 }}>
                  {t("scanQr")}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  setErrorInfo(null);
                  setMode("manual");
                }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.secondaryCta,
                  {
                    borderColor: colors.border.default,
                    backgroundColor: pressed ? colors.bg.pressed : "transparent",
                    borderRadius: radius.pill
                  }
                ]}
              >
                <Server size={18} color={colors.fg.primary} strokeWidth={1.75} />
                <Text style={{ color: colors.fg.primary, fontWeight: "600", fontSize: 15 }}>
                  {t("connectManually")}
                </Text>
              </Pressable>

              <Pressable accessibilityRole="link" onPress={() => openSitePage("download/", locale)} style={{ minHeight: 44, alignItems: "center", justifyContent: "center" }}>
                <Text style={{ color: colors.accent.text, fontSize: 13 }}>
                  {locale === "ja" ? "ホストがまだない場合は、入れ方を見る" : "No Host yet? See how to install one"}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {mode === "scan" ? (
            <View style={{ gap: 12 }}>
              <Text style={{ color: colors.fg.secondary, fontSize: 13, textAlign: "center" }}>
                Scan the QR code from `nexusctl pair` on your host.
              </Text>
              <View style={[styles.cameraBox, { borderRadius: radius.md, borderColor: colors.border.default }]}>
                <CameraView
                  style={StyleSheet.absoluteFill}
                  barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                  onBarcodeScanned={({ data }) => handleQrScanned(data)}
                />
                <View pointerEvents="none" style={styles.viewfinderWrap}>
                  <View style={styles.viewfinderBox}>
                    <View style={[styles.corner, styles.cornerTL]} />
                    <View style={[styles.corner, styles.cornerTR]} />
                    <View style={[styles.corner, styles.cornerBL]} />
                    <View style={[styles.corner, styles.cornerBR]} />
                  </View>
                </View>
              </View>
              <Pressable
                onPress={() => setMode("choice")}
                style={[styles.secondaryCta, { borderColor: colors.border.default, borderRadius: radius.pill }]}
              >
                <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>{t("cancel")}</Text>
              </Pressable>
            </View>
          ) : null}

          {mode === "manual" ? (
            <View style={{ gap: 12 }}>
              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.fg.secondary }]}>HTTPS Origin</Text>
                <TextInput
                  {...URL_INPUT_PROPS}
                  accessibilityLabel="HTTPS Origin"
                  value={origin}
                  onChangeText={setOrigin}
                  placeholder="https://my-host.ts.net:8445"
                  placeholderTextColor={colors.fg.muted}
                  style={[
                    styles.input,
                    { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.subtle, borderRadius: radius.md }
                  ]}
                />
              </View>
              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.fg.secondary }]}>Server ID</Text>
                <TextInput
                  {...ASCII_INPUT_PROPS}
                  accessibilityLabel="Server ID"
                  value={serverId}
                  onChangeText={setServerId}
                  placeholder="srv_..."
                  placeholderTextColor={colors.fg.muted}
                  style={[
                    styles.input,
                    { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.subtle, borderRadius: radius.md, fontFamily: MONO_FONT_FAMILY }
                  ]}
                />
              </View>
              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.fg.secondary }]}>One-time Code (or QR JSON)</Text>
                <TextInput
                  {...ASCII_INPUT_PROPS}
                  accessibilityLabel="One-time Code"
                  value={code}
                  onChangeText={setCode}
                  placeholder="Paste code from `nexusctl pair`"
                  placeholderTextColor={colors.fg.muted}
                  style={[
                    styles.input,
                    { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.subtle, borderRadius: radius.md, fontFamily: MONO_FONT_FAMILY }
                  ]}
                />
              </View>
              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.fg.secondary }]}>Device Name</Text>
                <TextInput
                  accessibilityLabel="Device Name"
                  value={deviceName}
                  onChangeText={setDeviceName}
                  placeholder="iPhone 12"
                  placeholderTextColor={colors.fg.muted}
                  style={[
                    styles.input,
                    { color: colors.fg.primary, borderColor: colors.border.default, backgroundColor: colors.bg.subtle, borderRadius: radius.md }
                  ]}
                />
              </View>
              <Pressable
                onPress={handleManualReview}
                style={[styles.primaryCta, { backgroundColor: colors.accent.solid, borderRadius: radius.pill }]}
              >
                <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 15 }}>
                  {t("pairConfirmTitle")}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setMode("choice")}
                style={[styles.secondaryCta, { borderColor: colors.border.default, borderRadius: radius.pill }]}
              >
                <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>{t("cancel")}</Text>
              </Pressable>
            </View>
          ) : null}

          {mode === "confirm" && pendingPayload ? (
            <View
              style={[
                styles.confirmBox,
                { backgroundColor: colors.bg.subtle, borderColor: colors.border.default, borderRadius: radius.md }
              ]}
            >
              <Text style={{ color: colors.fg.primary, fontSize: 16, fontWeight: "600" }}>
                {t("pairConfirmTitle")}
              </Text>
              <Text selectable numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={{ color: colors.fg.primary, fontFamily: MONO_FONT_FAMILY, fontSize: 12 }}>
                {pendingPayload.origin}
              </Text>
              <Text style={{ color: colors.fg.secondary, fontFamily: MONO_FONT_FAMILY, fontSize: 12 }}>
                {`Server ID: ${pendingPayload.serverId.slice(0, 16)}…`}
              </Text>
              <Pressable
                disabled={submitting}
                onPress={handleConfirmPair}
                style={[
                  styles.primaryCta,
                  { backgroundColor: colors.accent.solid, borderRadius: radius.pill, opacity: submitting ? 0.6 : 1 }
                ]}
              >
                {submitting ? (
                  <ActivityIndicator color={colors.fg.onAccent} />
                ) : (
                  <Text style={{ color: colors.fg.onAccent, fontWeight: "600", fontSize: 15 }}>
                    {t("pairConfirmAction")}
                  </Text>
                )}
              </Pressable>
              <Pressable
                disabled={submitting}
                accessibilityRole="button"
                onPress={() => setMode(confirmOriginMode)}
                style={[styles.secondaryCta, { borderColor: colors.border.default, borderRadius: radius.pill }]}
              >
                <Text style={{ color: colors.fg.primary, fontWeight: "600" }}>{confirmOriginMode === "manual" ? "Edit details" : t("cancel")}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </ScrollView>
      </SafeAreaView>
    </KeyboardAvoidingScreen>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1
  },
  scroll: {
    flexGrow: 1,
    justifyContent: "center",
    padding: 20,
    paddingBottom: 32
  },
  cardWrap: {
    width: "100%",
    maxWidth: 440,
    alignSelf: "center",
    gap: 20
  },
  brand: {
    gap: 6,
    alignItems: "center",
    marginBottom: 8
  },
  brandLockup: { flexDirection: "row", alignItems: "center", gap: 10 },
  brandIcon: { width: 36, height: 36, borderRadius: 8 },
  brandName: {
    fontSize: 28,
    fontWeight: "700"
  },
  tagline: {
    fontSize: 14,
    textAlign: "center"
  },
  actions: {
    gap: 12
  },
  primaryCta: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 20
  },
  secondaryCta: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 20,
    borderWidth: 1
  },
  errorCard: {
    flexDirection: "row",
    gap: 10,
    padding: 12,
    borderWidth: 1,
    borderLeftWidth: 3
  },
  cameraBox: {
    height: 300,
    overflow: "hidden",
    borderWidth: 1,
    position: "relative"
  },
  viewfinderWrap: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center"
  },
  viewfinderBox: {
    width: 196,
    height: 196,
    position: "relative"
  },
  corner: {
    position: "absolute",
    width: 24,
    height: 24,
    borderColor: "rgba(255,255,255,0.88)"
  },
  cornerTL: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 6 },
  cornerTR: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 6 },
  cornerBL: { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 6 },
  cornerBR: { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 6 },
  field: {
    gap: 6
  },
  label: {
    fontSize: 13,
    fontWeight: "500"
  },
  input: {
    borderWidth: 1,
    minHeight: 46,
    paddingHorizontal: 12,
    fontSize: 14
  },
  confirmBox: {
    borderWidth: 1,
    padding: 16,
    gap: 12
  }
});
