#!/usr/bin/env tsx

import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSharedContextRoots } from "../src/context/shared-context-policy.js";
import { SharedContextSync } from "../src/context/shared-context-sync.js";
import { resolveAntigravityHome } from "../src/context/antigravity-context.js";

function printResult(result: ReturnType<SharedContextSync["sync"]>, argv: string[]): void {
  const full = argv.includes("--full");
  const pretty = argv.includes("--pretty");
  const disabledSkills = result.composition.disabledSkills;
  const compact = {
    status: "published",
    commonSourceRoot: result.commonSourceRoot,
    userSourceRoot: result.userSourceRoot,
    runtimeRoot: result.runtimeRoot,
    runtimeSkillCacheReloaded: false,
    composition: {
      commonSkills: result.composition.commonSkills,
      userSkills: result.composition.userSkills,
      commonPromptsFiles: result.composition.commonPromptsFiles,
      userPromptsFiles: result.composition.userPromptsFiles,
      disabledSkillCount: disabledSkills.length,
      ...(disabledSkills.length > 0 ? { disabledSkills: disabledSkills.slice(0, 20) } : {}),
      ...(disabledSkills.length > 20 ? { disabledSkillsTruncated: true } : {})
    },
    origins: result.originManifest,
    mcp: result.mcp,
    clients: {
      codex: result.codex,
      opencode: result.opencode,
      claude: result.claude,
      ...(result.antigravity ? { antigravity: result.antigravity } : {})
    },
    removedLegacySurfaceCount: result.removedLegacySurfaces.length
  };
  console.log(JSON.stringify(full ? result : compact, null, pretty ? 2 : 0));
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const unknown = argv.filter((arg) => arg !== "--full" && arg !== "--pretty");
  if (unknown.length > 0) {
    console.error(`NG  shared sync unknown option(s): ${unknown.join(" ")}`);
    return 1;
  }

  try {
    // Resolve from the physical release even when the current directory is elsewhere.
    const commonContextRoot = path.resolve(fileURLToPath(new URL(
      import.meta.url.endsWith(".ts") ? "../global/" : "../../global/", import.meta.url,
    )));
    const roots = resolveSharedContextRoots();
    const sync = new SharedContextSync({
      commonContextRoot,
      nexusContextHome: roots.nexusContextHome,
      configHome: roots.nexusHome,
      codexHome: roots.codexHome,
      opencodeConfigHome: roots.opencodeHome,
      claudeHome: roots.claudeHome,
      antigravityHome: resolveAntigravityHome(),
      enforceCleanCommon: true,
    });
    const result = sync.sync();

    printResult(result, argv);
    return 0;
  } catch (error) {
    console.error(`NG  ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
