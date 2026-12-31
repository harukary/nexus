import fs from "node:fs";
import path from "node:path";
import { assertSyncPathWithinRoot } from "../context/sync-tree.js";

const BOT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** `<context home>/agents/<slug>`, built only from a validated DB slug. */
export function botHomeDir(contextHome: string, slug: string): string {
  if (!contextHome.trim() || !path.isAbsolute(contextHome)) throw new Error("bot_home_unavailable");
  if (!BOT_SLUG_RE.test(slug)) throw new Error("invalid_bot_slug");
  return path.join(contextHome, "agents", slug);
}

/** Canonical Home cwd. Rejects a missing folder and symlinks below the context
 * home, so a Bot Home cannot redirect execution to another directory. This is
 * the only route into the protected context home; general path policy is unchanged. */
export function resolveBotHomeCwd(contextHome: string, slug: string): string {
  const lexical = botHomeDir(contextHome, slug);
  let canonical: string;
  let expected: string;
  try {
    canonical = fs.realpathSync.native(lexical);
    expected = path.join(fs.realpathSync.native(contextHome), "agents", slug);
  } catch {
    throw new Error("bot_home_unavailable");
  }
  if (canonical !== expected || !fs.statSync(canonical).isDirectory()) throw new Error("bot_home_unavailable");
  return canonical;
}

export function ensureBotHomeDir(contextHome: string, slug: string): string {
  const directory = botHomeDir(contextHome, slug);
  fs.mkdirSync(path.join(contextHome, "agents"), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return resolveBotHomeCwd(contextHome, slug);
}

export function ensureClaudeBotSkillsLink(botHome: string): void {
  const source = path.join(botHome, ".agents", "skills");
  const claude = path.join(botHome, ".claude");
  const link = path.join(claude, "skills");
  assertSyncPathWithinRoot(botHome, source);
  assertSyncPathWithinRoot(botHome, claude);
  fs.mkdirSync(claude, { recursive: true, mode: 0o700 });
  const target = "../.agents/skills";
  try {
    fs.symlinkSync(target, link, "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!fs.lstatSync(link).isSymbolicLink() || path.resolve(claude, fs.readlinkSync(link)) !== source) {
      throw new Error("bot_home_claude_skills_link_conflict");
    }
  }
}
