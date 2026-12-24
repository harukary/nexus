import { BACKEND_LABELS, type BackendKind } from "@nexus/client/types";
import { CLAUDE_PATH, CODEX_PATH, OPENCODE_FRAME_PATH, OPENCODE_INNER_PATH } from "@nexus/client/brandPaths";
import antigravity from "../../../mobile/assets/brand/antigravity.png";

/** The same marks as Mobile. `label` is omitted when the name is already announced. */
export function BackendIcon({ backend, size = 14, label = false }: { backend: BackendKind; size?: number; label?: boolean }) {
  // A newer host may report a backend this build does not know.
  if (!BACKEND_LABELS[backend]) return null;
  return <span className="backend-icon" style={{ width: size, height: size }} title={BACKEND_LABELS[backend].full}
    {...(label ? { role: "img", "aria-label": BACKEND_LABELS[backend].full } : { "aria-hidden": true })}>
    {backend === "antigravity" ? <img src={antigravity} alt="" />
      : backend === "claude" ? <svg viewBox="0 0 94 94"><path d={CLAUDE_PATH} fill="#D97757" /></svg>
      : backend === "codex" ? <svg viewBox="175 175 366 366"><path d={CODEX_PATH} fill="currentColor" /></svg>
      : <svg viewBox="-30 0 300 300"><path d={OPENCODE_INNER_PATH} fill="var(--control-border)" opacity=".5" /><path d={OPENCODE_FRAME_PATH} fill="currentColor" /></svg>}
  </span>;
}
