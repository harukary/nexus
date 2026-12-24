import type { SqliteStore } from "../../src/storage/sqlite.js";

export function recordedEventTypes(store: SqliteStore, limit = 50): string[] {
  return store.listEventLogs({ limit }).map((entry) => entry.eventType);
}
