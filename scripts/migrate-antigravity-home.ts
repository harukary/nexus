import os from "node:os";
import path from "node:path";
import { migrateAntigravityHome } from "../src/backends/antigravity/legacy-home.js";
import { defaultSqlitePath, resolvePathLikeFromBase } from "../src/config/paths.js";
import { resolveRuntimeEnv } from "../src/config/runtime-env.js";
import { resolveSharedContextRoots } from "../src/context/shared-context-policy.js";

const args = process.argv.slice(2);
if (args.join(" ") !== "--confirm-offline" && args.join(" ") !== "--cleanup-legacy --confirm-offline") {
  console.error("Usage: nexusctl context migrate-antigravity [--cleanup-legacy] --confirm-offline");
  process.exit(2);
}
const { envRaw } = resolveRuntimeEnv();
const { nexusHome, nexusContextHome } = resolveSharedContextRoots(envRaw);
const sqlitePath = envRaw.SQLITE_PATH?.trim()
  ? resolvePathLikeFromBase(envRaw.SQLITE_PATH, nexusHome) : defaultSqlitePath(nexusHome);
try {
  const result = await migrateAntigravityHome({
    nexusHome, osHome: os.homedir(), sqlitePath,
    userRoot: path.join(nexusContextHome, "user"), cleanup: args.includes("--cleanup-legacy")
  });
  console.log(JSON.stringify(result));
  if ("missing" in result && result.missing) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
