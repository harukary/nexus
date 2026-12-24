import { useEffect, useState } from "react";
import { MessageSquarePlus, X } from "lucide-react";
import type { FileRef } from "@nexus/client/types";

export type Ask = (ref: FileRef) => void;
export type LineRange = { start: number; end: number };

/** Click selects one line; Shift+click extends from it. `scope` resets the selection. */
export function useLineSelection(scope: string) {
  const [range, setRange] = useState<(LineRange & { anchor: number }) | null>(null);
  useEffect(() => setRange(null), [scope]);
  const pick = (line: number, extend: boolean) => setRange(old => extend && old
    ? { anchor: old.anchor, start: Math.min(old.anchor, line), end: Math.max(old.anchor, line) }
    : old && old.start === line && old.end === line ? null : { anchor: line, start: line, end: line });
  return { range, pick, clear: () => setRange(null), has: (line: number) => !!range && line >= range.start && line <= range.end };
}

export function AskBar({ range, ask, clear }: { range: LineRange; ask: () => void; clear: () => void }) {
  return <div className="ask-bar" role="status">
    <span>{range.start === range.end ? "L" + range.start : "L" + range.start + "–L" + range.end} selected</span>
    <button className="primary" onClick={() => { ask(); clear(); }}><MessageSquarePlus size={14} />Ask AI</button>
    <button className="icon-button" aria-label="Clear selection" onClick={clear}><X size={14} /></button>
  </div>;
}
