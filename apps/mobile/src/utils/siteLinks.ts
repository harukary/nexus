import { Alert, Linking } from "react-native";

export const WEBSITE_URL = "https://nexus.harukary.com/";

export type SitePage = "" | "download/" | "support/" | "terms/" | "privacy/";

// Every page except the home page carries its Japanese text under #ja.
export function sitePageUrl(page: SitePage, locale: string): string {
  return WEBSITE_URL + page + (locale === "ja" && page ? "#ja" : "");
}

export function openSitePage(page: SitePage, locale: string): void {
  void Linking.openURL(sitePageUrl(page, locale)).catch(() =>
    Alert.alert(locale === "ja" ? "ページを開けません" : "Could not open the page", sitePageUrl(page, locale)));
}
