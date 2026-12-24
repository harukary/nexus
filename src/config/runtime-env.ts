import path from "node:path";
import { loadDotenvLike } from "./env.js";
import { defaultNexusHome, resolvePathLike } from "./paths.js";
import { configToEnvOverrides, loadNexusConfig, validateFeatureDependencies } from "./product-config.js";

/** Shared by direct server startup and launchd. Dotenv values are data, never shell code. */
export function resolveRuntimeEnv(processEnv: NodeJS.ProcessEnv = process.env) {
  const explicitHome = (processEnv.NEXUS_HOME ?? "").trim();
  const nexusHome = explicitHome ? resolvePathLike(explicitHome) : defaultNexusHome();
  const loadedConfig = loadNexusConfig({ nexusHome });
  if (loadedConfig.config) {
    const errors = validateFeatureDependencies(loadedConfig.config);
    if (errors.length) throw new Error(`Invalid nexus config: ${errors.join("; ")}`);
  }
  const envRaw: Record<string, string> = {
    ...loadDotenvLike(path.join(nexusHome, ".env")),
    ...(loadedConfig.config ? configToEnvOverrides(loadedConfig.config) : {}),
    ...Object.fromEntries(Object.entries(processEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    NEXUS_HOME: nexusHome
  };
  // Prior installations without independent ACP configuration used Codex's
  // environment/defaults. Refuse an ambiguous override instead of broadening
  // the permissions during migration. New provider settings never follow Codex.
  if (loadedConfig.legacyPermissions && loadedConfig.config?.backends.antigravity.enabled) {
    const codex = loadedConfig.config.backends.codex;
    if (envRaw.CODEX_SANDBOX_MODE !== codex.sandboxMode || envRaw.CODEX_APPROVAL_POLICY !== codex.approvalPolicy) {
      throw new Error("Resolve conflicting legacy Codex environment permission overrides before migrating Antigravity");
    }
  }
  return { envRaw, loadedConfig };
}
