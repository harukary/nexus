import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATION_FILE_RE = /^[0-9]{3}_.+\.sql$/;

export type StorageMigration = {
  name: string;
  sql: string;
};

export type StorageMigrationBundle = {
  dir: string;
  migrations: StorageMigration[];
};

export function resolveStorageMigrationsDir(input: { repoRoot?: string } = {}): string {
  const candidates = [
    ...(input.repoRoot ? [path.resolve(input.repoRoot, "src/storage/migrations")] : []),
    path.resolve(__dirname, "migrations")
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) {
      return candidate;
    }
  }
  throw new Error(`migrations directory not found; checked: ${candidates.join(", ")}`);
}

export function loadStorageMigrations(input: { repoRoot?: string } = {}): StorageMigrationBundle {
  const dir = resolveStorageMigrationsDir(input);
  const migrationFiles = fs
    .readdirSync(dir)
    .filter((name) => MIGRATION_FILE_RE.test(name))
    .sort();
  return {
    dir,
    migrations: migrationFiles.map((name) => ({
      name,
      sql: fs.readFileSync(path.join(dir, name), "utf8")
    }))
  };
}
