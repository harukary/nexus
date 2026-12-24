// Internal shell bridge. stdout is captured by the trusted caller, never shown or logged.
import { loadNexusDotenv, resolveRuntimeSecretValue } from "./cli-common.mjs";
try {
  const key = process.argv[2];
  const { dotenv } = loadNexusDotenv();
  const value = resolveRuntimeSecretValue(key, dotenv);
  if (!value) process.exitCode = 1;
  else process.stdout.write(value);
} catch { process.exitCode = 1; }
