import { buildActivityTimeline } from "@nexus/client/homeActivity";
import type { HostManagement, SystemActivityResponse } from "@nexus/client/types";

/** Foreground polling cadence. A staleTime also limits what a foreground return
 * or a screen re-entry reads again; explicit invalidation ignores it. */
export const CLIENT_INFO_POLL_MS = 120_000;
/** Shorter than the interval: the host status dots should catch up after a real absence. */
export const CLIENT_INFO_STALE_MS = 60_000;
export const BOT_HOME_DETAIL_POLL_MS = 60_000;
export const BOT_OPEN_DETAIL_POLL_MS = 30_000;
export const BOT_WORK_THREADS_POLL_MS = 30_000;
/** Only for Hosts without `GET /api/bots/:id/work-threads`. */
export const BOT_WORK_FALLBACK_POLL_MS = 15_000;
export const BRANCHES_POLL_MS = 60_000;
export const BRANCHES_STALE_MS = 30_000;
export const HISTORY_POLL_MS = 30_000;
export const DEFINITIONS_POLL_MS = 30_000;
export const MANAGEMENT_POLL_MS = 60_000;
export const HOST_DEVICES_POLL_MS = 30_000;
/** Upper rate for reply checkpoints and Turn metadata; other events sync at once. */
export const THREAD_SYNC_THROTTLE_MS = 1_000;
/** Covers state that changes outside the conversation event log. */
export const THREAD_SYNC_POLL_MS = 10_000;

const IDLE_MS = 30_000, ACTIVE_MS = 5_000;

export type LiveActivityView = "attention" | "unread" | "running" | "history" | "automation" | "context";

function hasRunningWork(data: SystemActivityResponse): boolean {
  return data.jobs.some(job => job.running) || buildActivityTimeline([{
    serverId: "", deviceId: "", name: "", online: true, paired: true, connecting: false, data, history: data.history
  }]).running.length > 0;
}

/** History and Automations only need the live snapshot for badges and status. */
export function liveActivityInterval(view: LiveActivityView, data: SystemActivityResponse | undefined): number | false {
  if (view === "context") return false;
  if (view === "history" || view === "automation") return IDLE_MS;
  return data && hasRunningWork(data) ? 10_000 : IDLE_MS;
}

export function operationsInterval(operations: readonly { state: string }[] | undefined): number {
  return operations?.some(operation => operation.state === "running") ? 2_500 : 60_000;
}

export function hostStatusInterval(data: HostManagement | undefined): number {
  const busy = data && (data.maintenanceBusy || data.checking
    || ["requested", "draining", "restarting"].includes(data.restart.state)
    || ["draining", "building", "restarting"].includes(data.operation?.state ?? ""));
  return busy ? ACTIVE_MS : IDLE_MS;
}

/** Scheduled tasks and automation definitions while their sheet is visible. */
export function runningSheetInterval(running: boolean): number {
  return running ? ACTIVE_MS : IDLE_MS;
}

/** Records the latest signature per host. The first successful read is only a
 * baseline, so it must not trigger a second read of what was just fetched. */
export function signatureChanged(seen: Record<string, string>, key: string, signature: string): boolean {
  const previous = seen[key];
  seen[key] = signature;
  return previous !== undefined && previous !== signature;
}

export const PROJECT_PAGE_POLL_MS = 30_000;
/** Threads created on another device must still surface a filtered-out project. */
export const PROJECT_REEVALUATE_MS = 5 * 60_000;

type ReadTimes = { state: { dataUpdatedAt: number; errorUpdatedAt: number } };

/** Time left until the ceiling, measured from the last read so that leaving and
 * re-entering the screen does not push the deadline back. */
export function reevaluationDelay({ state }: ReadTimes, now = Date.now()): number {
  const last = Math.max(state.dataUpdatedAt, state.errorUpdatedAt);
  return last ? Math.max(1_000, PROJECT_REEVALUATE_MS - (now - last)) : PROJECT_REEVALUATE_MS;
}

export function projectPagePolicy({ index, enabled, shown, searching, reordering, withThreadsOnly }: {
  index: number; enabled: boolean; shown: boolean; searching: boolean; reordering: boolean; withThreadsOnly: boolean;
}) {
  if (index > 0) return { staleTime: 120_000, refetchInterval: false as const };
  const idle = { staleTime: 15_000, refetchInterval: false as const };
  if (searching || reordering) return idle;
  if (shown) return { staleTime: 15_000, refetchInterval: enabled ? PROJECT_PAGE_POLL_MS : false as const };
  if (withThreadsOnly) return { staleTime: PROJECT_REEVALUATE_MS, refetchInterval: enabled ? reevaluationDelay : false as const };
  return idle;
}

/** Pages that just came into view and are older than one polling period. */
export function newlyShownStale(
  previous: ReadonlySet<string>,
  shown: readonly { key: string; dataUpdatedAt: number }[],
  now = Date.now(),
): string[] {
  return shown.filter(page => !previous.has(page.key) && page.dataUpdatedAt > 0
    && now - page.dataUpdatedAt >= PROJECT_PAGE_POLL_MS).map(page => page.key);
}

/** Delay before retrying a failed timeline refresh: 1s, doubling up to 30s. */
export const timelineRetryDelayMs=(failures:number)=>Math.min(30_000,1_000*2**Math.max(0,failures-1));
