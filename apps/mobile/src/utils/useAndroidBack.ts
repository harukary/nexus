import { useCallback } from "react";
import { BackHandler } from "react-native";
import { useFocusEffect } from "expo-router";

/**
 * Handles Android system back while the route is focused. `handler` is null when there is nothing
 * in-screen to close, which leaves back to the navigator. Never fires while a Modal is open.
 */
export function useAndroidBack(handler: (() => void) | null): void {
  useFocusEffect(
    useCallback(() => {
      if (!handler) return undefined;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        handler();
        return true;
      });
      return () => subscription.remove();
    }, [handler])
  );
}
