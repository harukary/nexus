import { describe, expect, it } from "vitest";
import {
  formatTabBadge,
  getLastMainTab,
  MOBILE_TAB_ROUTES,
  resolveMainTabFromPathname,
  setLastMainTab,
  shouldShowThreadTabBar,
  subscribeLastMainTab
} from "../src/features/tabs/mobileTabState";

describe("mobileTabState", () => {
  it("maps main tab pathnames and ignores non-tab routes", () => {
    expect(resolveMainTabFromPathname("/activity")).toBe("activity");
    expect(resolveMainTabFromPathname("/")).toBe("index");
    expect(resolveMainTabFromPathname("/index")).toBe("index");
    expect(resolveMainTabFromPathname("/projects")).toBe("index");
    expect(resolveMainTabFromPathname("/bots")).toBe("bots");
    expect(resolveMainTabFromPathname("/usage")).toBe("usage");
    expect(resolveMainTabFromPathname("/pages")).toBe("pages");
    expect(resolveMainTabFromPathname("/page")).toBeNull();
    expect(resolveMainTabFromPathname("/settings")).toBeNull();
    expect(resolveMainTabFromPathname("/notifications")).toBeNull();
    expect(resolveMainTabFromPathname("/conversation/conv_1")).toBeNull();
    expect(resolveMainTabFromPathname("/project/proj_1")).toBeNull();
  });

  it("shows the Thread footer tab bar only on compact width with the keyboard hidden", () => {
    expect(shouldShowThreadTabBar(390, false)).toBe(true);
    expect(shouldShowThreadTabBar(767, false)).toBe(true);
    expect(shouldShowThreadTabBar(390, true)).toBe(false);
    expect(shouldShowThreadTabBar(768, false)).toBe(false);
    expect(shouldShowThreadTabBar(1024, false)).toBe(false);
  });

  it("keeps canonical routes for all tabs and formats badges", () => {
    expect(MOBILE_TAB_ROUTES).toEqual({
      activity: "/(tabs)/activity",
      index: "/(tabs)",
      bots: "/(tabs)/bots",
      pages: "/(tabs)/pages",
      usage: "/(tabs)/usage"
    });
    expect(formatTabBadge(0)).toBeNull();
    expect(formatTabBadge(3)).toBe("3");
    expect(formatTabBadge(100)).toBe("99+");
  });

  it("notifies subscribers only when the last main tab changes", () => {
    let calls = 0;
    const unsubscribe = subscribeLastMainTab(() => {
      calls++;
    });
    try {
      setLastMainTab(null);
      const initial = getLastMainTab();
      expect(initial).toBeNull();
      setLastMainTab("bots");
      expect(getLastMainTab()).toBe("bots");
      setLastMainTab("bots");
      expect(calls).toBe(1);
      setLastMainTab("index");
      expect(getLastMainTab()).toBe("index");
      expect(calls).toBe(2);
    } finally {
      setLastMainTab(null);
      unsubscribe();
    }
  });
});
