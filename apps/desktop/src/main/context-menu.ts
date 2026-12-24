import { clipboard, Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";

/** Standard macOS text menu. Rows with their own React menu cancel the event, so it never reaches here. */
export function attachContextMenu(window: BrowserWindow) {
  const contents = window.webContents;
  contents.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = [];
    if (params.misspelledWord) {
      for (const word of params.dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => contents.replaceMisspelling(word) });
      items.push({ label: "Add to Dictionary", click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord) }, { type: "separator" });
    }
    if (/^https?:\/\//i.test(params.linkURL)) items.push({ label: "Copy Link", click: () => clipboard.writeText(params.linkURL) }, { type: "separator" });
    if (params.isEditable) items.push(
      { role: "cut", enabled: params.editFlags.canCut }, { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste }, { type: "separator" }, { role: "selectAll" });
    else if (params.selectionText.trim()) items.push({ role: "copy" }, { role: "selectAll" });
    else if (items.at(-1)?.type === "separator") items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
}
