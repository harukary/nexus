import { defaultNexusHome, resolvePathLike } from "../src/config/paths.js";
import { loadNexusConfig, resolveFeatureEnabled } from "../src/config/product-config.js";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptFile = fileURLToPath(import.meta.url);
const explicitRoot = process.argv[2];
// Existing source invocation has no argument; the compiled entry must receive
// the absolute, selected product root instead of resolving dependencies in dist/.
const repoRoot = explicitRoot ?? (scriptFile.endsWith(".ts") ? path.resolve(path.dirname(scriptFile), "..") : "");
if (!path.isAbsolute(repoRoot) || process.argv.length > 3) {
  throw new Error("Browser dependency check requires the absolute product root.");
}

const { config } = loadNexusConfig({ nexusHome: resolvePathLike(process.env.NEXUS_HOME?.trim() || defaultNexusHome()) });
if (!resolveFeatureEnabled(config, "browser")) {
  console.log("Browser dependency: skipped (feature disabled).");
} else {
  const runtime = pathToFileURL(path.join(repoRoot, "scripts/cli/browser/agent-browser-runtime.mjs")).href;
  const { checkAgentBrowser } = await import(runtime) as typeof import("./cli/browser/agent-browser-runtime.mjs");
  const result = await checkAgentBrowser(repoRoot);
  if (result.status === "available") {
    console.log("Browser dependency: agent-browser " + result.version);
  } else {
    // The core installation is usable without the optional Browser feature.
    console.warn("Browser dependency unavailable: " + result.message + " Disable Browser if not required.");
  }
}
