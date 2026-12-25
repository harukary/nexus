import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BOT_AGENTS_MAX_BYTES, writeBotFile } from "./files.js";
import { resolveBotHomeCwd } from "./paths.js";

/** One generation of MEMORY.md undo, kept beside the file it describes.
 *
 * `pending` is the content before the running Home turn, `undo` the latest change
 * a turn made, and `notice` an undo the next Home input still has to report. */
const STATE_FILE = ".memory-undo.json";

export interface BotMemoryChange {
  previousContent: string;
  previousHash: string;
  afterHash: string;
  changedAt: string;
}

interface MemoryState {
  pending?: { content: string; hash: string };
  undo?: BotMemoryChange;
  notice?: { changedAt: string };
}

const hashOf = (content: string) => createHash("sha256").update(content).digest("hex");

function readRegularFile(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : null;
  }
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(fd, "utf8") : null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The whole file, not the prompt-sized prefix, so no edit goes unnoticed. Null
 * when it cannot be restored faithfully (not a regular file, or far over the cap). */
function snapshotMemory(contextHome: string, slug: string): { content: string; hash: string } | null {
  const content = readRegularFile(path.join(resolveBotHomeCwd(contextHome, slug), "MEMORY.md"), BOT_AGENTS_MAX_BYTES);
  return content === null ? null : { content, hash: hashOf(content) };
}

function readState(contextHome: string, slug: string): MemoryState {
  const raw = readRegularFile(path.join(resolveBotHomeCwd(contextHome, slug), STATE_FILE), 8 * BOT_AGENTS_MAX_BYTES);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as MemoryState;
  } catch {
    return {};
  }
}

function writeState(contextHome: string, slug: string, state: MemoryState): void {
  const directory = resolveBotHomeCwd(contextHome, slug);
  const temporary = path.join(directory, `${STATE_FILE}.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, path.join(directory, STATE_FILE));
}

/** Compares MEMORY.md with the pre-turn snapshot. A turn without a change keeps
 * the earlier undo record. */
export function settleMemoryTurn(contextHome: string, slug: string): void {
  const { pending, ...state } = readState(contextHome, slug);
  if (!pending) return;
  const after = snapshotMemory(contextHome, slug);
  if (!after) {
    delete state.undo;
  } else if (after.hash !== pending.hash) {
    state.undo = {
      previousContent: pending.content, previousHash: pending.hash, afterHash: after.hash, changedAt: new Date().toISOString()
    };
  }
  writeState(contextHome, slug, state);
}

/** Call only while no Home turn is running: a running turn keeps its first snapshot. */
export function beginMemoryTurn(contextHome: string, slug: string): void {
  settleMemoryTurn(contextHome, slug);
  const before = snapshotMemory(contextHome, slug);
  if (before) writeState(contextHome, slug, { ...readState(contextHome, slug), pending: before });
}

/** For an input that never reached the backend. */
export function discardMemoryTurn(contextHome: string, slug: string): void {
  const { pending, ...state } = readState(contextHome, slug);
  if (pending) writeState(contextHome, slug, state);
}

/** The latest change, only while MEMORY.md is still exactly as that turn left it. */
export function undoableMemoryChange(contextHome: string, slug: string): BotMemoryChange | null {
  const { undo } = readState(contextHome, slug);
  return undo && snapshotMemory(contextHome, slug)?.hash === undo.afterHash ? undo : null;
}

export function undoMemoryChange(contextHome: string, slug: string): void {
  const { undo, ...state } = readState(contextHome, slug);
  if (!undo) throw new Error("memory_undo_unavailable");
  if (snapshotMemory(contextHome, slug)?.hash !== undo.afterHash) throw new Error("memory_undo_conflict");
  writeBotFile(contextHome, slug, "MEMORY.md", undo.previousContent);
  writeState(contextHome, slug, { ...state, notice: { changedAt: undo.changedAt } });
}

/** Prompt text telling the Bot about an undo its conversation history does not show. */
export function memoryCorrectionNotice(contextHome: string, slug: string): string {
  const { notice } = readState(contextHome, slug);
  if (!notice) return "";
  return [
    "<bot_correction>",
    `The operator undid your MEMORY.md edit recorded at ${notice.changedAt}. MEMORY.md has its earlier content again.`,
    "The edit still appears in this conversation, but it no longer applies. Do not write it back unless the operator asks. Re-read MEMORY.md before relying on it.",
    "</bot_correction>"
  ].join("\n");
}

export function clearMemoryCorrectionNotice(contextHome: string, slug: string): void {
  const { notice, ...state } = readState(contextHome, slug);
  if (notice) writeState(contextHome, slug, state);
}
