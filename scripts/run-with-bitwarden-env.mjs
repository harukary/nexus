// Existing project scripts use this adapter. Credential lookup and execution
// are owned by the provider-neutral CLI; no second resolver or shell projection.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadNexusDotenv } from "./cli/lib/cli-common.mjs";
import { loadSecretSettings } from "../src/config/secret-resolver.mjs";
const args = process.argv.slice(2);
const usage = "Usage: scripts/run-with-bitwarden-env.sh [--project-id ID] [--account ACCOUNT] ENV=KEY ... -- command [args...]";
if (["-h","--help"].includes(args[0])) { console.log(usage); process.exit(0); }
try {
  const settings = loadSecretSettings(loadNexusDotenv().dotenv);
  if (settings.provider !== "bitwarden") throw new Error("Bitwarden is not configured");
  const mappings = [];
  while (args.length && args[0] !== "--") {
    const arg = args.shift();
    if (arg === "--project-id" || arg === "--account") {
      const expected = arg === "--project-id" ? settings.projectId : settings.accessToken.source === "keychain" ? settings.accessToken.account : undefined;
      const supplied = args.shift();
      // Existing callers may specify their former keychain account even
      // when the installation explicitly selects a protected token file.
      if (!supplied || (expected && supplied !== expected)) throw new Error("Configured Bitwarden identity mismatch");
    } else mappings.push("--env", arg);
  }
  if (args.shift() !== "--" || !mappings.length || !args.length) throw new Error(usage);
  const cli = fileURLToPath(new URL("./cli/secrets.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "run", ...mappings, "--", ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} catch {
  console.error("Credential runner: invalid arguments or configured Bitwarden identity");
  process.exitCode = 2;
}
