import React, { useEffect, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Platform, type StyleProp, type TextInputProps, type ViewStyle } from "react-native";

/**
 * Root view for every surface that contains a text input, including bottom sheets.
 *
 * Android is edge-to-edge, so the window does not resize for the keyboard and both platforms need
 * explicit padding. React Native measures this view relative to its parent, so it must start at the
 * top of the window (or be offset only by its parent's padding).
 */
export function KeyboardAvoidingScreen({
  style,
  children
}: {
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  return (
    <KeyboardAvoidingView style={[{ flex: 1 }, style]} behavior="padding">
      {children}
    </KeyboardAvoidingView>
  );
}

/** The home indicator is covered while the keyboard is open, so bottom insets must not be added on top of it. */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () => setVisible(true));
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}

const LITERAL_INPUT_PROPS: TextInputProps = {
  autoCapitalize: "none",
  autoCorrect: false,
  spellCheck: false,
  autoComplete: "off"
};

/** For IDs and codes: keeps Japanese keyboards from converting the typed characters. */
export const ASCII_INPUT_PROPS: TextInputProps = {
  ...LITERAL_INPUT_PROPS,
  keyboardType: Platform.OS === "ios" ? "ascii-capable" : "visible-password"
};

export const URL_INPUT_PROPS: TextInputProps = { ...LITERAL_INPUT_PROPS, keyboardType: "url" };
