import { Menu, type MenuItemConstructorOptions } from "electron";
import { COMMANDS, type CommandId, type CommandMenu } from "../shared/commands";

/** The renderer owns the keys: it cancels what it handles, so an accelerator never fires twice. */
export function buildAppMenu(run: (id: CommandId) => void) {
  const items = (menu: CommandMenu): MenuItemConstructorOptions[] => COMMANDS.filter(command => command.menu === menu).map(command => ({
    id: command.id, label: command.label, click: () => run(command.id),
    ...(command.accelerators[0] ? { accelerator: command.accelerators[0] } : {}),
    // Numbered tabs stay keyboard-only to keep the menu short.
    visible: !command.id.startsWith("tab-"), acceleratorWorksWhenHidden: true,
  }));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Nexus Desktop", submenu: [{ role: "about" }, { type: "separator" }, ...items("app"), { type: "separator" }, { role: "services" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] },
    { label: "File", submenu: [...items("File"), { type: "separator" }, { role: "close", label: "Close Window", accelerator: "CmdOrCtrl+Shift+W" }] },
    { role: "editMenu" },
    { label: "View", submenu: [...items("View"), { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    { label: "Thread", submenu: items("Thread") },
    { label: "Go", submenu: items("Go") },
    { role: "windowMenu" },
  ]));
}
