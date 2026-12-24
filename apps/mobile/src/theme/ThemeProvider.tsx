import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useColorScheme } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DEFAULT_THEME_PREFERENCES, type ResolvedTheme, type ThemePreferences } from "./tokens";
import { resolveTheme } from "./resolveTheme";

const STORAGE_KEY = "nexus.theme.preferences.v1";

interface ThemeContextValue {
  theme: ResolvedTheme;
  preferences: ThemePreferences;
  updatePreferences: (patch: Partial<ThemePreferences>) => void;
  resetPreferences: () => void;
  isLoaded: boolean;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useColorScheme();
  const [preferences, setPreferences] = useState<ThemePreferences>(DEFAULT_THEME_PREFERENCES);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        if (!active || !raw) return;
        try {
          const parsed = JSON.parse(raw) as Partial<ThemePreferences>;
          setPreferences((prev) => ({ ...prev, ...parsed }));
        } catch {
          // Ignore corrupted stored preferences and keep defaults.
        }
      })
      .finally(() => {
        if (active) setIsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const updatePreferences = useCallback((patch: Partial<ThemePreferences>) => {
    setPreferences((prev) => {
      const next: ThemePreferences = { ...prev, ...patch };
      void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const resetPreferences = useCallback(() => {
    setPreferences(DEFAULT_THEME_PREFERENCES);
    void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_THEME_PREFERENCES));
  }, []);

  const theme = useMemo(
    () => resolveTheme(preferences, systemScheme === "dark" ? "dark" : "light"),
    [preferences, systemScheme]
  );

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, preferences, updatePreferences, resetPreferences, isLoaded }),
    [theme, preferences, updatePreferences, resetPreferences, isLoaded]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used inside ThemeProvider");
  }
  return ctx;
}
