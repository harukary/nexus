import React, { useEffect, useMemo, useRef } from "react";
import { Animated, Modal, PanResponder, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { X } from "lucide-react-native";
import { useTheme } from "../theme";
import { useI18n } from "../i18n/I18nProvider";
import { KeyboardAvoidingScreen, useKeyboardVisible } from "./keyboard";

export function BottomSheetModal({
  visible,
  title,
  titleIcon,
  onClose,
  expanded = false,
  tall = false,
  fixedTop,
  footer,
  scrollResetKey,
  children
}: {
  visible: boolean;
  title: string;
  titleIcon?: React.ReactNode;
  onClose: () => void;
  expanded?: boolean;
  tall?: boolean;
  fixedTop?: React.ReactNode;
  footer?: React.ReactNode;
  scrollResetKey?: string;
  children: React.ReactNode;
}) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const { colors, radius, space } = theme;
  const bodyRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const translateY = useRef(new Animated.Value(0)).current;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (visible) translateY.setValue(0);
  }, [translateY, visible]);
  useEffect(() => {
    if (scrollResetKey !== undefined) bodyRef.current?.scrollTo({ y: 0, animated: false });
  }, [scrollResetKey]);
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderMove: (_evt, g) => {
          translateY.setValue(Math.max(0, g.dy));
        },
        onPanResponderRelease: (_evt, g) => {
          if (g.dy > 90 || g.vy > 0.8) {
            onCloseRef.current();
          }
          Animated.spring(translateY, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start();
        },
        onPanResponderTerminate: () => {
          Animated.spring(translateY, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start();
        }
      }),
    [translateY]
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <KeyboardAvoidingScreen style={[styles.backdrop, { backgroundColor: colors.bg.scrim }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close sheet" />
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            expanded && styles.expandedSheet,
            tall && styles.tallSheet,
            {
              backgroundColor: colors.bg.raised,
              borderColor: colors.border.default,
              borderTopLeftRadius: radius.sheet,
              borderTopRightRadius: radius.sheet,
              paddingBottom: keyboardVisible ? space[3] : Math.max(insets.bottom, space[5]),
              transform: [{ translateY }]
            }
          ]}
        >
          <View {...panResponder.panHandlers}>
            <View style={[styles.handle, { backgroundColor: colors.border.default }]} />
            <View style={[styles.header, { borderBottomColor: colors.border.subtle }]}>
              {titleIcon ? <View style={{ marginRight: 8 }}>{titleIcon}</View> : null}
              <Text
                numberOfLines={1}
                style={[styles.title, { color: colors.fg.primary }]}
                accessibilityRole="header"
              >
                {title}
              </Text>
              <Pressable
                onPress={onClose}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel={t("close")}
                style={({ pressed }) => [
                  styles.closeBtn,
                  pressed && { backgroundColor: colors.bg.pressed }
                ]}
              >
                <X size={20} color={colors.fg.secondary} strokeWidth={1.75} />
              </Pressable>
            </View>
          </View>
          {fixedTop ? <View style={styles.fixedTop}>{fixedTop}</View> : null}
          <ScrollView
            ref={bodyRef}
            style={expanded ? styles.expandedBody : styles.body}
            contentContainerStyle={styles.bodyContent}
            keyboardShouldPersistTaps="handled"
          >
            {children}
          </ScrollView>
          {footer ? (
            <View style={[styles.footer, { borderTopColor: colors.border.subtle }]}>{footer}</View>
          ) : null}
        </Animated.View>
      </KeyboardAvoidingScreen>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    justifyContent: "flex-end"
  },
  sheet: {
    maxHeight: "86%",
    borderTopWidth: 1,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    paddingTop: 10
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 999,
    alignSelf: "center",
    marginBottom: 10
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: 1
  },
  title: {
    fontSize: 16,
    fontWeight: "600",
    flex: 1
  },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center"
  },
  expandedSheet: {
    height: "86%"
  },
  tallSheet: { height: "94%", maxHeight: "94%" },
  fixedTop: { paddingHorizontal: 16, paddingTop: 10, gap: 4 },
  body: {
    flexGrow: 0,
    flexShrink: 1
  },
  expandedBody: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minHeight: 0
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8
  },
  bodyContent: {
    padding: 16,
    gap: 12
  }
});
