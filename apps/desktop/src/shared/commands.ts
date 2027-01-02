/** One definition for the menu bar, keyboard handling and command palette. */
export type CommandId =
  | "palette" | "new-thread" | "close-tab" | "search-threads" | "find" | "stop" | "review-request"
  | "dashboard" | "projects" | "bots" | "pages" | "providers" | "settings" | "hosts" | "context" | "appearance" | "automation"
  | "notifications" | "toggle-sidebar" | "toggle-inspector"
  | "back" | "forward" | "next-tab" | "previous-tab"
  | "tab-1" | "tab-2" | "tab-3" | "tab-4" | "tab-5" | "tab-6" | "tab-7" | "tab-8" | "tab-9";
export type CommandMenu = "app" | "File" | "View" | "Thread" | "Go";
export type Command = { id: CommandId; label: string; menu: CommandMenu; accelerators: string[] };

export const COMMANDS: readonly Command[] = [
  { id: "settings", label: "Settings…", menu: "app", accelerators: ["CmdOrCtrl+,"] },
  { id: "new-thread", label: "New Thread", menu: "File", accelerators: ["CmdOrCtrl+N"] },
  { id: "close-tab", label: "Close Tab", menu: "File", accelerators: ["CmdOrCtrl+W"] },
  { id: "toggle-sidebar", label: "Toggle Navigator", menu: "View", accelerators: ["CmdOrCtrl+B"] },
  { id: "toggle-inspector", label: "Toggle Inspector", menu: "View", accelerators: ["CmdOrCtrl+Alt+B"] },
  { id: "find", label: "Find in Thread…", menu: "Thread", accelerators: ["CmdOrCtrl+F"] },
  { id: "review-request", label: "Review Pending Request", menu: "Thread", accelerators: ["CmdOrCtrl+Shift+A"] },
  { id: "stop", label: "Stop Running Turn", menu: "Thread", accelerators: ["CmdOrCtrl+."] },
  { id: "palette", label: "Command Palette…", menu: "Go", accelerators: ["CmdOrCtrl+K"] },
  { id: "search-threads", label: "Search Threads", menu: "Go", accelerators: ["CmdOrCtrl+Shift+F"] },
  { id: "dashboard", label: "Dashboard", menu: "Go", accelerators: ["CmdOrCtrl+1"] },
  { id: "projects", label: "Projects", menu: "Go", accelerators: ["CmdOrCtrl+2"] },
  { id: "bots", label: "Bots", menu: "Go", accelerators: ["CmdOrCtrl+3"] },
  { id: "providers", label: "Providers", menu: "Go", accelerators: ["CmdOrCtrl+4"] },
  { id: "pages", label: "Pages", menu: "Go", accelerators: ["CmdOrCtrl+5"] },
  { id: "hosts", label: "Hosts", menu: "Go", accelerators: [] },
  { id: "context", label: "Context", menu: "Go", accelerators: [] },
  { id: "appearance", label: "Appearance", menu: "Go", accelerators: [] },
  { id: "automation", label: "Automations", menu: "Go", accelerators: [] },
  { id: "notifications", label: "Notifications", menu: "Go", accelerators: ["CmdOrCtrl+Shift+Y"] },
  { id: "back", label: "Back", menu: "Go", accelerators: ["CmdOrCtrl+["] },
  { id: "forward", label: "Forward", menu: "Go", accelerators: ["CmdOrCtrl+]"] },
  { id: "next-tab", label: "Next Tab", menu: "Go", accelerators: ["Ctrl+Tab", "CmdOrCtrl+Shift+]"] },
  { id: "previous-tab", label: "Previous Tab", menu: "Go", accelerators: ["Ctrl+Shift+Tab", "CmdOrCtrl+Shift+["] },
  ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map(n => ({ id: `tab-${n}` as CommandId, label: n === 9 ? "Last Tab" : `Tab ${n}`, menu: "Go" as const, accelerators: [`CmdOrCtrl+Alt+${n}`] })),
];

export type KeyInput = { key: string; code: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

// Keys whose `key` value changes with Shift or Option are matched by physical position.
const CODES: Record<string, string> = { "[": "BracketLeft", "]": "BracketRight", ".": "Period", ",": "Comma" };

function matches(accelerator: string, event: KeyInput): boolean {
  const parts = accelerator.split("+"), name = parts.pop()!;
  const command = parts.includes("CmdOrCtrl"), control = parts.includes("Ctrl");
  if (command ? !(event.metaKey || event.ctrlKey) : control ? !event.ctrlKey || event.metaKey : false) return false;
  if (event.shiftKey !== parts.includes("Shift") || event.altKey !== parts.includes("Alt")) return false;
  if (CODES[name]) return event.code === CODES[name] || !event.shiftKey && event.key === name;
  if (event.altKey) return event.code === (/\d/.test(name) ? "Digit" : "Key") + name;
  return event.key.toLowerCase() === name.toLowerCase();
}

export function commandForKey(event: KeyInput): CommandId | null {
  return COMMANDS.find(command => command.accelerators.some(value => matches(value, event)))?.id ?? null;
}

export function shortcutLabel(id: CommandId): string {
  const accelerator = COMMANDS.find(command => command.id === id)?.accelerators[0];
  return accelerator?.replace("CmdOrCtrl+Alt+", "⌘⌥").replace("CmdOrCtrl+Shift+", "⌘⇧").replace("CmdOrCtrl+", "⌘") ?? "";
}
