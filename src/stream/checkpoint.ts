/** A live item writes at most one ordinary checkpoint per interval.
 * Callers retain the authoritative cumulative text and flush at execution boundaries.
 * Pass onTrailing to flush buffered chunks once the current interval expires, and
 * call cancel() on completion, interruption, error, or dispose/close to avoid leaks.
 */
export const LIVE_CHECKPOINT_INTERVAL_MS = 300;

export class CheckpointClock {
  private last = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingFlush: (() => void) | undefined;

  take(now = performance.now(), onTrailing?: () => void): boolean {
    const elapsed = now - this.last;
    if (elapsed >= LIVE_CHECKPOINT_INTERVAL_MS) {
      this.cancel();
      this.last = now;
      return true;
    }
    if (onTrailing) {
      this.pendingFlush = onTrailing;
      if (this.timer === undefined) {
        this.timer = setTimeout(() => {
          const flush = this.pendingFlush;
          this.timer = undefined;
          this.pendingFlush = undefined;
          if (!flush) return;
          this.last = performance.now();
          flush();
        }, Math.max(0, LIVE_CHECKPOINT_INTERVAL_MS - elapsed));
      }
    }
    return false;
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingFlush = undefined;
  }
}
