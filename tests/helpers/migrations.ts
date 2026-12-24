import { loadStorageMigrations } from "../../src/storage/migrations-loader.js";
import type { SqliteStore } from "../../src/storage/sqlite.js";

export const TEST_MIGRATIONS = loadStorageMigrations({ repoRoot: process.cwd() }).migrations;

export function applyTestMigrations(store: SqliteStore): void {
  store.applyMigrations([...TEST_MIGRATIONS]);
}
