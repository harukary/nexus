export type MobileTabId = "activity" | "index" | "bots" | "usage" | "settings";

export const MOBILE_TAB_BAR_HEIGHT = 50;
export const TABLET_BREAKPOINT = 768;

export const MOBILE_TAB_ROUTES: Record<
  MobileTabId,
  "/(tabs)/activity" | "/(tabs)" | "/(tabs)/bots" | "/(tabs)/usage" | "/(tabs)/settings"
> = {
  activity: "/(tabs)/activity",
  index: "/(tabs)",
  bots: "/(tabs)/bots",
  usage: "/(tabs)/usage",
  settings: "/(tabs)/settings"
};

export function resolveMainTabFromPathname(pathname: string): MobileTabId | null {
  switch (pathname) {
    case "/activity":
      return "activity";
    case "/":
    case "/index":
    case "/projects":
      return "index";
    case "/bots":
      return "bots";
    case "/usage":
      return "usage";
    case "/settings":
      return "settings";
    default:
      return null;
  }
}

export function shouldShowThreadTabBar(width: number, keyboardVisible: boolean): boolean {
  return width < TABLET_BREAKPOINT && !keyboardVisible;
}

export function formatTabBadge(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}

let lastMainTab: MobileTabId | null = null;
const listeners = new Set<() => void>();

export function getLastMainTab(): MobileTabId | null {
  return lastMainTab;
}

export function setLastMainTab(tab: MobileTabId | null): void {
  if (lastMainTab === tab) return;
  lastMainTab = tab;
  for (const listener of listeners) listener();
}

export function subscribeLastMainTab(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
