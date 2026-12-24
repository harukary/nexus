import type { CronJobEntry, CronJobSchedule } from "../storage/sqlite.js";

const DEFAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const MINUTE_MS = 60_000;

type ZonedDateParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
};

const weekdayMap = new Map<string, number>([
  ["sun", 0],
  ["mon", 1],
  ["tue", 2],
  ["wed", 3],
  ["thu", 4],
  ["fri", 5],
  ["sat", 6]
]);

function buildFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    weekday: "short"
  });
}

function getZonedParts(timeZone: string, epochMs: number): ZonedDateParts {
  const parts = buildFormatter(timeZone).formatToParts(new Date(epochMs));
  const out: Partial<ZonedDateParts> = {};
  for (const part of parts) {
    if (part.type === "year") out.year = Number(part.value);
    if (part.type === "month") out.month = Number(part.value);
    if (part.type === "day") out.day = Number(part.value);
    if (part.type === "hour") out.hour = Number(part.value);
    if (part.type === "minute") out.minute = Number(part.value);
    if (part.type === "second") out.second = Number(part.value);
    if (part.type === "weekday") out.weekday = weekdayMap.get(part.value.toLowerCase()) ?? 0;
  }
  return out as ZonedDateParts;
}

function findNextWallClockMatch(
  timeZone: string,
  nowMs: number,
  predicate: (parts: ZonedDateParts) => boolean,
  maxMinutes: number
): number {
  const start = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let offset = 0; offset <= maxMinutes; offset += 1) {
    const candidate = start + offset * MINUTE_MS;
    const parts = getZonedParts(timeZone, candidate);
    if (parts.second !== 0) {
      continue;
    }
    if (predicate(parts)) {
      return candidate;
    }
  }
  throw new Error(`unable to compute next wall-clock cron run for timezone ${timeZone}`);
}

export function normalizeSchedule(schedule: CronJobSchedule): CronJobSchedule {
  if (schedule.kind === "hourly") {
    return { ...schedule, timeZone: schedule.timeZone || DEFAULT_TIMEZONE };
  }
  if (schedule.kind === "interval") {
    return { ...schedule, timeZone: schedule.timeZone || DEFAULT_TIMEZONE };
  }
  if (schedule.kind === "daily") {
    return { ...schedule, timeZone: schedule.timeZone || DEFAULT_TIMEZONE };
  }
  if (schedule.kind === "weekly") {
    return { ...schedule, timeZone: schedule.timeZone || DEFAULT_TIMEZONE };
  }
  return schedule;
}

export function computeNextRunAtMs(scheduleInput: CronJobSchedule, nowMs: number): number {
  const schedule = normalizeSchedule(scheduleInput);
  if (schedule.kind === "at") {
    return schedule.atMs;
  }
  if (schedule.kind === "every") {
    return nowMs + schedule.everySec * 1000;
  }
  if (schedule.kind === "hourly") {
    return findNextWallClockMatch(schedule.timeZone, nowMs, (parts) => parts.minute === schedule.minute, 180);
  }
  if (schedule.kind === "interval") {
    const intervalHours = Math.floor(schedule.everySec / 3600);
    return findNextWallClockMatch(
      schedule.timeZone,
      nowMs,
      (parts) =>
        parts.minute === schedule.minute &&
        (parts.hour - schedule.hour + 24) % intervalHours === 0,
      60 * 49
    );
  }
  if (schedule.kind === "daily") {
    return findNextWallClockMatch(
      schedule.timeZone,
      nowMs,
      (parts) => parts.hour === schedule.hour && parts.minute === schedule.minute,
      60 * 49
    );
  }
  return findNextWallClockMatch(
    schedule.timeZone,
    nowMs,
    (parts) => parts.weekday === schedule.weekday && parts.hour === schedule.hour && parts.minute === schedule.minute,
    60 * 24 * 15
  );
}

export function nextRunAfterSuccess(job: Pick<CronJobEntry,"schedule">, finishedAtMs: number): number | undefined {
  if (!job.schedule || job.schedule.kind === "at") {
    return undefined;
  }
  return computeNextRunAtMs(job.schedule, finishedAtMs);
}

export function nextRunAfterError(job: Pick<CronJobEntry,"schedule">, finishedAtMs: number): number | undefined {
  if (!job.schedule || job.schedule.kind === "at") {
    return undefined;
  }
  if (job.schedule.kind === "every") {
    return finishedAtMs + Math.min(300_000, job.schedule.everySec * 1000);
  }
  return computeNextRunAtMs(job.schedule, finishedAtMs + MINUTE_MS);
}
