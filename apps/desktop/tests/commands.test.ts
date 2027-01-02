import { describe, expect, it } from "vitest";
import { commandForKey, shortcutLabel, type KeyInput } from "../src/shared/commands";
import { visibleState } from "../src/main/window-state";

const press = (key: string, code: string, modifiers: Partial<KeyInput> = {}): KeyInput =>
  ({ key, code, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...modifiers });

describe("commandForKey", () => {
  it("maps each shortcut to one command", () => {
    expect(commandForKey(press("k", "KeyK", { metaKey: true }))).toBe("palette");
    expect(commandForKey(press("F", "KeyF", { metaKey: true, shiftKey: true }))).toBe("search-threads");
    expect(commandForKey(press("f", "KeyF", { metaKey: true }))).toBe("find");
    expect(commandForKey(press("∫", "KeyB", { metaKey: true, altKey: true }))).toBe("toggle-inspector");
    expect(commandForKey(press("Tab", "Tab", { ctrlKey: true }))).toBe("next-tab");
    expect(commandForKey(press("Tab", "Tab", { ctrlKey: true, shiftKey: true }))).toBe("previous-tab");
    expect(commandForKey(press("{", "BracketLeft", { metaKey: true, shiftKey: true }))).toBe("previous-tab");
    expect(commandForKey(press("[", "BracketLeft", { metaKey: true }))).toBe("back");
    expect(["1", "2", "3", "4", "5"].map(n => commandForKey(press(n, "Digit" + n, { metaKey: true })))).toEqual(["dashboard", "projects", "bots", "providers", "pages"]);
    expect(commandForKey(press(",", "Comma", { metaKey: true }))).toBe("settings");
    expect(commandForKey(press("£", "Digit3", { metaKey: true, altKey: true }))).toBe("tab-3");
  });
  it("ignores plain typing and extra modifiers", () => {
    expect(commandForKey(press("k", "KeyK"))).toBeNull();
    expect(commandForKey(press("Tab", "Tab"))).toBeNull();
    expect(commandForKey(press("n", "KeyN", { metaKey: true, shiftKey: true }))).toBeNull();
    expect(shortcutLabel("review-request")).toBe("⌘⇧A");
  });
});

describe("visibleState", () => {
  const displays = [{ x: 0, y: 25, width: 1440, height: 875 }];
  it("restores a frame that is still reachable and drops one on a removed display", () => {
    const bounds = { x: 100, y: 80, width: 1200, height: 800 };
    expect(visibleState({ bounds, maximized: true }, displays)).toEqual({ bounds, maximized: true });
    expect(visibleState({ bounds: { ...bounds, x: 3000 } }, displays)).toBeNull();
    expect(visibleState({ bounds: { ...bounds, width: "wide" } }, displays)).toBeNull();
  });
});
