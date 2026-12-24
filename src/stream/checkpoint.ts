/** A live item writes at most one ordinary checkpoint per interval.
 * Callers retain the authoritative cumulative text and flush at an execution boundary.
 * No timers: closing a backend cannot leave a callback targeting a closed store.
 */
export const LIVE_CHECKPOINT_INTERVAL_MS = 300;

export class CheckpointClock {
  private last = -Infinity;

  take(now = performance.now()): boolean {
    if (now - this.last < LIVE_CHECKPOINT_INTERVAL_MS) return false;
    this.last = now;
    return true;
  }
}
