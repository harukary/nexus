import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "./migrations.js";

export function createTestStore(): SqliteStore {
  const store = new SqliteStore(":memory:");
  applyTestMigrations(store);
  return store;
}
