import React, { createContext, useContext } from "react";
import { MESSAGES, type Locale, type MessageKey } from "./messages";

interface I18nContextValue {
  locale: Locale;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const value: I18nContextValue = {
  locale: "en",
  t(key, vars) {
    let template: string = MESSAGES.en[key];
    for (const [name, variable] of Object.entries(vars ?? {})) {
      template = template.replace(`{${name}}`, String(variable));
    }
    return template;
  }
};
const I18nContext = createContext(value);
export function I18nProvider({ children }: { children: React.ReactNode }) {
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
