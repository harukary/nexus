import { useRef, useState } from "react";
import { Target } from "lucide-react";
import type { ConversationGoal } from "@nexus/client/types";
import { AnchoredPanel } from "./AnchoredPanel";

export type GoalAction = "pause" | "resume" | "cancel";
const CURRENT = ["active", "waiting", "paused", "blocked", "usage_limited"];
const elapsed = (ms: number) => ms >= 3600000 ? Math.floor(ms / 3600000) + "h " + Math.floor(ms % 3600000 / 60000) + "m" : Math.max(1, Math.round(ms / 60000)) + "m";

/** One line above the timeline while the thread has a current goal, as on Mobile. */
export function GoalStrip({ goal, disabled, run }: { goal: ConversationGoal | null | undefined; disabled: boolean; run: (action: GoalAction) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  if (!goal || !CURRENT.includes(goal.status)) return null;
  const running = goal.status === "active" || goal.status === "waiting";
  const metrics = [goal.turnCount ? goal.turnCount + (goal.turnCount === 1 ? " turn" : " turns") : "", goal.elapsedMs ? elapsed(goal.elapsedMs) : ""].filter(Boolean).join(" · ");
  const act = async (action: GoalAction) => {
    if (lock.current || action === "cancel" && !window.confirm("Cancel this goal?")) return;
    lock.current = true; setBusy(true); setError("");
    try { await run(action); } catch (e) { setError((e as Error).message); } finally { lock.current = false; setBusy(false); }
  };
  return <div className="goal-strip popover-anchor">
    <button className="goal-summary" aria-label="Goal details" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <span className={"thread-dot " + (running ? "running" : "attention")} aria-hidden="true" />
      <Target size={14} />
      <span className="goal-objective">{goal.objective}</span>
      <small>{goal.status.replace("_", " ")}{metrics ? " · " + metrics : ""}</small>
    </button>
    {open && <AnchoredPanel label="Goal" className="goal-panel" close={() => setOpen(false)} busy={busy}>
      <p className="long-text">{goal.objective}</p>
      <p className="meta">{goal.status.replace("_", " ")}{goal.stopReason ? " · " + goal.stopReason : ""}{metrics ? " · " + metrics : ""}</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="secondary" disabled={disabled || busy} onClick={() => void act(running ? "pause" : "resume")}>{running ? "Pause" : "Resume"}</button>
        <button className="danger-button" disabled={disabled || busy} onClick={() => void act("cancel")}>Cancel goal</button>
      </div>
    </AnchoredPanel>}
  </div>;
}
