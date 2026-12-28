import type {TimelinePage} from "@nexus/client/types";
import {TIMELINE_WINDOW_LIMIT,HISTORY_PAGE_SIZE,HISTORY_INITIAL_SIZE,historyPrefetchDirection,historyCursor,historyFailed,historyRequestLimit,extendVisibleHistory,type HistoryDirection,type HistoryCursors,type TimelineMetrics} from "@nexus/client/timeline";
export {HISTORY_PAGE_SIZE,HISTORY_INITIAL_SIZE,historyPrefetchDirection,historyCursor,historyFailed,historyRequestLimit,extendVisibleHistory,type HistoryDirection,type HistoryCursors,type TimelineMetrics};

const NEAR_BOTTOM_PT = 60;

/** Latest content offset, independent of the initial input anchor. */
export function bottomTimelineOffset(metrics: TimelineMetrics): number {
  return Math.max(0, metrics.contentHeight - metrics.viewportHeight);
}

export function isNearBottom(metrics: TimelineMetrics, offsetY: number): boolean {
  return metrics.viewportHeight + offsetY >= metrics.contentHeight - NEAR_BOTTOM_PT;
}

// Reading the latest content is a viewport observation, independent of
// whether an older/newer request is pending.
export function isLatestViewport(page:TimelinePage|null,metrics:TimelineMetrics,offsetY:number):boolean{
  return Boolean(page&&!page.hasMoreNewer&&metrics.viewportHeight>0&&metrics.contentHeight>0&&isNearBottom(metrics,offsetY));
}

/** A follower that did not move up is behind only because content grew. */
export function isContentGrowthUnderFollow({metrics,previousY,offsetY,hasMoreNewer,followEnabled,atBottom,userScrolling}:{
  metrics:TimelineMetrics;previousY:number;offsetY:number;hasMoreNewer:boolean;followEnabled:boolean;atBottom:boolean;userScrolling:boolean;
}):boolean{
  return followEnabled&&atBottom&&!userScrolling&&!hasMoreNewer&&offsetY>=previousY-1&&!isNearBottom(metrics,offsetY);
}

/** An explicit latest jump must reach the actual end, not the ordinary near-bottom threshold. */
export function isLatestNavigationReached(page:TimelinePage|null,metrics:TimelineMetrics,offsetY:number):boolean{
  return isLatestViewport(page,metrics,offsetY)&&offsetY>=bottomTimelineOffset(metrics)-1;
}

/** Merging history invalidates measurements, not an established follow intent. */
export function retainFollowAfterHistory(follow:boolean,atBottom:boolean,merged:TimelinePage):boolean{
  return follow&&atBottom&&!merged.hasMoreNewer;
}

export type TimelineScrollMode="jumping_anchor"|"jumping_latest"|"following_live"|"reading_history";

export function resolveTimelineScrollMode({
  hasScrollTarget,
  latestJumping,
  anchorWindow,
  followEnabled,
  atBottom
}:{
  hasScrollTarget:boolean;
  latestJumping:boolean;
  anchorWindow:boolean;
  followEnabled:boolean;
  atBottom:boolean;
}):TimelineScrollMode{
  if(hasScrollTarget)return "jumping_anchor";
  if(latestJumping)return "jumping_latest";
  if(!anchorWindow&&followEnabled&&atBottom)return "following_live";
  return "reading_history";
}

/**
 * Only enable native maintainVisibleContentPosition when reading earlier history.
 * During live follow, sends, jumps, or Android keyboard transitions, Fabric's
 * MaintainVisibleScrollPositionHelper races programmatic scrollToOffset updates
 * and can desync scroll/clip geometry into a blank viewport.
 */
export function resolveMaintainVisibleContentPosition({
  platform,
  mode,
  timelineLength,
  hasMoreOlder,
  keyboardVisible
}:{
  platform:"ios"|"android"|string;
  mode:TimelineScrollMode;
  timelineLength:number;
  hasMoreOlder:boolean;
  keyboardVisible:boolean;
}):{minIndexForVisible:number}|undefined{
  if(timelineLength<=0||mode!=="reading_history")return undefined;
  if(platform==="ios")return {minIndexForVisible:0};
  if(platform==="android")return hasMoreOlder&&!keyboardVisible?{minIndexForVisible:0}:undefined;
  return undefined;
}

/** Returns a clamped offset when viewport growth leaves scrollY outside valid bounds. */
export function shouldClampScrollOffset(metrics:TimelineMetrics,offsetY:number):number|null{
  if(metrics.viewportHeight<=0||metrics.contentHeight<=0)return null;
  const maxOffset=bottomTimelineOffset(metrics);
  if(offsetY>maxOffset+1)return maxOffset;
  if(offsetY<-1)return 0;
  return null;
}

/** Single-owner decision for automatic layout/content-size scroll updates. */
export function resolveFollowScrollOffset({
  metrics,
  currentY,
  hasMoreNewer,
  followEnabled,
  atBottom,
  userScrolling,
  blocked
}:{
  metrics:TimelineMetrics;
  currentY:number;
  hasMoreNewer:boolean;
  followEnabled:boolean;
  atBottom:boolean;
  userScrolling:boolean;
  blocked:boolean;
}):number|null{
  if(blocked||userScrolling||metrics.viewportHeight<=0||metrics.contentHeight<=0)return null;
  if(!hasMoreNewer&&followEnabled&&atBottom){
    const target=bottomTimelineOffset(metrics);
    return Math.abs(target-currentY)>1?target:null;
  }
  return shouldClampScrollOffset(metrics,currentY);
}

/**
 * Computes the cloud notification read boundary timestamp (epoch ms) from the
 * conversation snapshot and its completed/failed turns.
 *
 * SQLite CURRENT_TIMESTAMP omits sub-second precision ("YYYY-MM-DD HH:MM:SS"),
 * whereas cloud_notification_outbox records unixepoch('subsec') * 1000. Adding
 * 999ms to second-precision timestamps covers the entire second that was
 * truncated without crossing into a future second.
 */
export function parseCloudReadBoundaryMs(
  timestamps: readonly (string | null | undefined)[],
): number | null {
  let latest: number | null = null;
  for (const raw of timestamps) {
    if (!raw) continue;
    const isSqliteSecond = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw);
    const normalized = isSqliteSecond ? raw.replace(" ", "T") + "Z" : raw;
    const parsed = Date.parse(normalized);
    if (!Number.isFinite(parsed) || parsed <= 0) continue;
    const candidate = isSqliteSecond ? parsed + 999 : parsed;
    if (latest === null || candidate > latest) latest = candidate;
  }
  return latest;
}



// Re-evaluate the current viewport after layout, visibility and fetch completion.
// An undersized viewport needs more data even if no scroll delta is possible.
export function historyDirections(metrics:TimelineMetrics,offsetY:number,direction:HistoryDirection|null,warmup:readonly HistoryDirection[]):HistoryDirection[]{
  if(metrics.viewportHeight<=0||metrics.contentHeight<=0)return [];
  const short=metrics.contentHeight<=metrics.viewportHeight+1;
  const threshold=metrics.viewportHeight*1.5;
  const near=direction==="older"?offsetY<=threshold:direction==="newer"?bottomTimelineOffset(metrics)-offsetY<=threshold:false;
  return [...new Set<HistoryDirection>([...(near&&direction?[direction]:[]),...warmup,...(short?["older","newer"] as const:[])])];
}
export function historyAttemptKey(direction:HistoryDirection,cursor:number,limit:number,visibleIds:readonly number[]):string{
  return JSON.stringify([direction,cursor,limit,[...visibleIds].sort((a,b)=>a-b)]);
}
