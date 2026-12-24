import fs from "node:fs";
import { resolveRuntimeEnv } from "../src/config/runtime-env.js";

const [repoRoot, outputPath] = process.argv.slice(2);
if (!repoRoot || !outputPath) throw new Error("Usage: load-runtime-env <repo-root> <private-output-file>");
const { envRaw } = resolveRuntimeEnv();
// NUL-delimited data is read with bash read -r, without eval or source.
// Shell launchers only need service and executable configuration. The Node
// process resolves its own credentials; no secret values enter this temp file.
const shellKeys = new Set([
  "NEXUS_HOME", "NEXUS_CONTEXT_HOME", "GATEWAY_HOST", "GATEWAY_PORT",
  "CODEX_COMMAND", "CLAUDE_COMMAND", "OPENCODE_COMMAND", "ANTIGRAVITY_COMMAND"
]);
const values = Object.entries(envRaw).filter(([key, value]) => shellKeys.has(key) && process.env[key] !== value);
fs.writeFileSync(outputPath, values.flatMap(([key, value]) => [key, value]).join("\0") + (values.length ? "\0" : ""), { mode: 0o600 });
