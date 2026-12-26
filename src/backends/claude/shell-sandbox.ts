import fs from "node:fs";
import path from "node:path";
import { getNestedRecord, parseJsonObject } from "../../core/payload.js";

const MANAGED_SETTINGS = [
  "/Library/Application Support/ClaudeCode/managed-settings.json",
  "/etc/claude-code/managed-settings.json"
];

/**
 * Whether Claude confines shell commands even in bypassPermissions mode, which its stream does not report.
 * Any settings file that enables it counts, whatever its precedence. A file that cannot be read is unknown.
 */
export function claudeShellSandbox(configDir: string, cwd: string): "on" | "off" | "unknown" {
  let state: "off" | "unknown" = "off";
  for (const file of [
    path.join(configDir, "settings.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.local.json"),
    ...MANAGED_SETTINGS
  ]) {
    try {
      const settings = parseJsonObject(fs.readFileSync(file, "utf8"));
      if (!settings) state = "unknown";
      else if (getNestedRecord(settings, "sandbox")?.enabled === true) return "on";
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) state = "unknown";
    }
  }
  return state;
}
