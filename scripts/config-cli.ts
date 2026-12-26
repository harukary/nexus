#!/usr/bin/env tsx

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FEATURE_IDS, FEATURE_REGISTRY, featureForSkill, type FeatureId } from "../src/config/feature-registry.js";
import {
  defaultNexusConfigPath,
  disableFeatureWithDependents,
  discoverManagedSkillNames,
  effectiveConfigReport,
  enableFeatureWithDependencies,
  nexusConfigSchema,
  loadNexusConfig,
  resolveFeatureEnabled,
  resolveSkillEnabled,
  skillModeSchema,
  restoreNexusConfigBackup,
  validateFeatureDependencies,
  writeNexusConfig,
  type NexusConfig,
} from "../src/config/product-config.js";
import { defaultNexusHome, resolvePathLike } from "../src/config/paths.js";

function fail(message: string): never {
  console.error(`NG  ${message}`);
  process.exit(1);
}

function usage(): void {
  console.log(`Usage:
  nexusctl config init [--force] [--full] [--pretty]
  nexusctl config validate [--pretty]
  nexusctl config rollback [--full] [--pretty]
  nexusctl config show [--full] [--pretty]
  nexusctl config effective [--full] [--pretty]
  nexusctl config get <path> [--pretty]
  nexusctl config set <path> <json-or-string> [--pretty]
  nexusctl config explain <path> [--pretty]
  nexusctl config features [--full] [--pretty]
  nexusctl config skills [<skill-name>] [--full] [--pretty]
  nexusctl config feature-enable <feature-id> [--full] [--pretty]
  nexusctl config feature-disable <feature-id> [--full] [--pretty]
  nexusctl config skill-enable <skill-name> [--full] [--pretty]
  nexusctl config skill-disable <skill-name> [--full] [--pretty]
  nexusctl config skill-set <skill-name> <auto|manual|disabled> [--full] [--pretty]
  nexusctl config is-feature-enabled <feature-id>
  nexusctl config feature-requires-skill-reload <feature-id>
  nexusctl config is-skill-enabled <skill-name>

Examples:
  nexusctl config set skills.overrides.browser disabled
  nexusctl config get backends.codex.sandboxMode`);
}

function printJson(value: unknown, argv: string[] = [], compactValue = value): void {
  console.log(JSON.stringify(wantsFull(argv) ? value : compactValue, null, argv.includes("--pretty") ? 2 : 0));
}

function wantsFull(argv: string[]): boolean {
  return argv.includes("--full");
}

function compactConfig(config: NexusConfig | null): Record<string, unknown> | null {
  if (!config) return null;
  const maxOverrides = 100;
  const overrideEntries = Object.entries(config.skills.overrides);
  const overrides = Object.fromEntries(overrideEntries.slice(0, maxOverrides));
  return {
    version: config.version,
    server: {
      host: config.server.host,
      port: config.server.port,
    },
    security: {
      webSearchMode: config.security.webSearchMode,
      cwdPolicy: config.security.cwdPolicy,
      deviceProjectRoots: config.security.deviceProjectRoots,
    },
    backends: {
      default: config.backends.default,
      codex: { sandboxMode: config.backends.codex.sandboxMode, approvalPolicy: config.backends.codex.approvalPolicy },
      antigravity: { permissions: config.backends.antigravity.permissions },
      enabled: Object.entries(config.backends)
        .filter(([key, value]) => key !== "default" && typeof value === "object" && value !== null && "enabled" in value && value.enabled)
        .map(([key]) => key),
    },
    features: {
      enabled: FEATURE_IDS.filter((id) => config.features[id]),
      disabled: FEATURE_IDS.filter((id) => !config.features[id]),
    },
    skills: {
      defaultMode: config.skills.defaultMode,
      overrides,
      ...(overrideEntries.length > maxOverrides
        ? { overrideCount: overrideEntries.length, overridesTruncated: true }
        : {}),
    },
    retention: config.retention,
  };
}

function compactEffectiveReport(report: Record<string, unknown>): Record<string, unknown> {
  const features = Array.isArray(report.features)
    ? report.features.map((feature) => {
      const value = feature as Record<string, unknown>;
      return { id: value.id, enabled: value.enabled };
    })
    : [];
  const skills = Array.isArray(report.skills)
    ? report.skills.map((skill) => {
      const value = skill as Record<string, unknown>;
      return {
        name: value.name,
        enabled: value.enabled,
        mode: value.mode,
        reason: value.reason,
        owningFeature: value.owningFeature,
      };
    })
    : [];
  return {
    source: report.source,
    config: compactConfig((report.config as NexusConfig | null | undefined) ?? null),
    features,
    ...(skills.length > 0 ? { skills } : {}),
  };
}

function resolveHome(): string {
  const explicit = (process.env.NEXUS_HOME ?? "").trim();
  return explicit.length > 0 ? resolvePathLike(explicit) : defaultNexusHome();
}

function readTemplate(): string {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return fs.readFileSync(path.join(repoRoot, "templates", "config.jsonc"), "utf8");
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function getPathValue(value: unknown, dottedPath: string): unknown {
  let current: unknown = value;
  for (const segment of dottedPath.split(".").filter(Boolean)) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function setPathValue(config: NexusConfig, dottedPath: string, value: unknown): NexusConfig {
  const clone = structuredClone(config) as unknown as Record<string, unknown>;
  const segments = dottedPath.split(".").filter(Boolean);
  if (segments.length === 0) fail("config path must not be empty");
  let current = clone;
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[segments.at(-1)!] = value;
  return nexusConfigSchema.parse(clone);
}


function restartRequiredForPath(dottedPath: string): boolean {
  if (dottedPath === "backends.claude.model") return false;
  if (dottedPath === "backends" || dottedPath.startsWith("backends.")) return true;
  if (dottedPath === "server" || dottedPath.startsWith("server.")) return true;
  if (dottedPath === "secrets" || dottedPath.startsWith("secrets.")) return true;
  const featureId = FEATURE_IDS.find((id) => dottedPath === `features.${id}`);
  return featureId ? FEATURE_REGISTRY[featureId].restartRequired : false;
}

function managedSkillNames(): string[] {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const contextHome = resolvePathLike((process.env.NEXUS_CONTEXT_HOME ?? "").trim() || resolveHome());
  return discoverManagedSkillNames({
    commonRoot: path.join(repoRoot, "global"),
    userRoot: path.join(contextHome, "user"),
  });
}

function loadRequired() {
  const home = resolveHome();
  const loaded = loadNexusConfig({ nexusHome: home });
  if (!loaded.exists || !loaded.config) fail(`config file is missing: ${loaded.path}. Run 'nexusctl config init'.`);
  return loaded as { path: string; exists: true; config: NexusConfig };
}

function updateConfigFile(input: {
  loaded: { path: string; config: NexusConfig };
  next: NexusConfig;
  action: string;
  argv?: string[];
}): void {
  const dependencyErrors = validateFeatureDependencies(input.next);
  if (dependencyErrors.length > 0) fail(dependencyErrors.join("; "));
  writeNexusConfig(input.loaded.path, input.next);
  printJson({
    status: "updated",
    action: input.action,
    path: input.loaded.path,
    ...(wantsFull(input.argv ?? []) ? { config: input.next } : {}),
  }, input.argv ?? []);
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const command = argv[0] ?? "show";
  const home = resolveHome();
  const configPath = defaultNexusConfigPath(home);
  try {
    if (command === "init") {
      const force = argv.includes("--force");
      if (fs.existsSync(configPath) && !force) fail(`config already exists: ${configPath}`);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const temp = `${configPath}.tmp-${process.pid}`;
      fs.writeFileSync(temp, readTemplate(), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(temp, configPath);
      const loaded = loadNexusConfig({ nexusHome: home });
      if (!loaded.config) fail("created config could not be loaded");
      printJson({
        status: "initialized",
        path: configPath,
        ...(wantsFull(argv) ? { config: loaded.config } : {}),
      }, argv);
      return 0;
    }
    if (command === "rollback") {
      const config = restoreNexusConfigBackup(configPath);
      printJson({
        status: "restored",
        path: configPath,
        backup: `${configPath}.bak`,
        ...(wantsFull(argv) ? { config } : {}),
      }, argv);
      return 0;
    }
    if (command === "validate") {
      const loaded = loadRequired();
      const dependencyErrors = validateFeatureDependencies(loaded.config);
      if (dependencyErrors.length > 0) fail(dependencyErrors.join("; "));
      printJson({ status: "valid", path: loaded.path, version: loaded.config.version }, argv);
      return 0;
    }
    if (command === "show") {
      const loaded = loadNexusConfig({ nexusHome: home });
      printJson(
        { path: loaded.path, exists: loaded.exists, config: loaded.config },
        argv,
        {
          path: loaded.path,
          exists: loaded.exists,
          version: loaded.config?.version ?? null,
          config: compactConfig(loaded.config),
        },
      );
      return 0;
    }
    if (command === "effective") {
      const loaded = loadNexusConfig({ nexusHome: home });
      const report = { path: loaded.path, exists: loaded.exists, ...effectiveConfigReport(loaded.config) };
      printJson(report, argv, { path: loaded.path, exists: loaded.exists, ...compactEffectiveReport(report) });
      return 0;
    }
    if (command === "get") {
      const dottedPath = argv[1];
      if (!dottedPath) fail("config get requires a path");
      const loaded = loadRequired();
      const value = getPathValue(loaded.config, dottedPath);
      if (value === undefined) fail(`unknown config path: ${dottedPath}`);
      printJson(value, argv);
      return 0;
    }
    if (command === "set") {
      const dottedPath = argv[1];
      const rawValue = argv[2];
      if (!dottedPath || rawValue === undefined) fail("config set requires <path> <json-or-string>");
      const loaded = loadRequired();
      const next = setPathValue(loaded.config, dottedPath, parseValue(rawValue));
      const dependencyErrors = validateFeatureDependencies(next);
      if (dependencyErrors.length > 0) fail(dependencyErrors.join("; "));
      writeNexusConfig(loaded.path, next);
      printJson({
        status: "updated",
        path: loaded.path,
        key: dottedPath,
        value: getPathValue(next, dottedPath),
        restartRequired: restartRequiredForPath(dottedPath),
      }, argv);
      return 0;
    }
    if (command === "explain") {
      const dottedPath = argv[1];
      if (!dottedPath) fail("config explain requires a path");
      const loaded = loadNexusConfig({ nexusHome: home });
      const effective = loaded.config ?? nexusConfigSchema.parse({});
      const value = getPathValue(effective, dottedPath);
      if (value === undefined) fail(`unknown config path: ${dottedPath}`);
      const feature = FEATURE_IDS.find((id) => `features.${id}` === dottedPath);
      printJson({
        path: dottedPath,
        value,
        source: loaded.exists ? "config.jsonc" : "legacy_default",
        restartRequired: feature ? FEATURE_REGISTRY[feature].restartRequired : restartRequiredForPath(dottedPath),
        description: feature ? FEATURE_REGISTRY[feature].description : null,
      }, argv);
      return 0;
    }
    if (command === "feature-enable" || command === "feature-disable") {
      const id = argv[1];
      if (!id || !FEATURE_IDS.includes(id as FeatureId)) fail(`unknown feature: ${id ?? ""}`);
      const loaded = loadRequired();
      const next = command === "feature-enable"
        ? enableFeatureWithDependencies(loaded.config, id as FeatureId)
        : disableFeatureWithDependents(loaded.config, id as FeatureId);
      updateConfigFile({ loaded, next, action: `${command}:${id}`, argv });
      return 0;
    }
    if (command === "skill-enable" || command === "skill-disable" || command === "skill-set") {
      const name = argv[1];
      if (!name) fail(`${command} requires a Skill name`);
      const mode = skillModeSchema.parse(command === "skill-set" ? argv[2] : command === "skill-enable" ? "auto" : "disabled");
      if (command === "skill-set" && !managedSkillNames().includes(name)) fail(`unknown managed Skill: ${name}`);
      const loaded = loadRequired();
      let next = structuredClone(loaded.config);
      if (mode !== "disabled") {
        const feature = featureForSkill(name);
        if (feature) next = enableFeatureWithDependencies(next, feature.id);
      }
      next.skills.overrides[name] = mode;
      updateConfigFile({ loaded, next: nexusConfigSchema.parse(next), action: `skill-set:${name}:${mode}`, argv });
      return 0;
    }
    if (command === "feature-requires-skill-reload") {
      const id = argv[1];
      if (!id || !FEATURE_IDS.includes(id as FeatureId)) return 2;
      return FEATURE_REGISTRY[id as FeatureId].skills.length > 0 ? 0 : 3;
    }
    if (command === "is-feature-enabled") {
      const id = argv[1];
      if (!id || !FEATURE_IDS.includes(id as (typeof FEATURE_IDS)[number])) return 2;
      const loaded = loadNexusConfig({ nexusHome: home });
      return resolveFeatureEnabled(loaded.config, id as (typeof FEATURE_IDS)[number]) ? 0 : 3;
    }
    if (command === "is-skill-enabled") {
      const name = argv[1];
      if (!name) return 2;
      const loaded = loadNexusConfig({ nexusHome: home });
      return resolveSkillEnabled(loaded.config, name).enabled ? 0 : 3;
    }
    if (command === "features") {
      const loaded = loadNexusConfig({ nexusHome: home });
      const features = FEATURE_IDS.map((id) => ({
        ...FEATURE_REGISTRY[id],
        id,
        enabled: resolveFeatureEnabled(loaded.config, id),
        source: loaded.exists ? "config.jsonc" : "legacy_default",
      }));
      if (wantsFull(argv)) {
        printJson(features, argv);
      } else {
        printJson({
          count: features.length,
          enabled: features.filter((feature) => feature.enabled).map((feature) => feature.id),
          disabled: features.filter((feature) => !feature.enabled).map((feature) => feature.id),
          restartRequired: features.filter((feature) => feature.restartRequired).map((feature) => feature.id),
        }, argv);
      }
      return 0;
    }
    if (command === "skills") {
      const loaded = loadNexusConfig({ nexusHome: home });
      const name = argv.slice(1).find((value) => !value.startsWith("--"));
      if (name) {
        printJson({ name, ...resolveSkillEnabled(loaded.config, name) }, argv);
      } else {
        const skills = managedSkillNames().map((skillName) => ({ skillName, ...resolveSkillEnabled(loaded.config, skillName) }));
        if (wantsFull(argv)) {
          printJson({
            defaultMode: loaded.config?.skills.defaultMode ?? "auto",
            overrides: loaded.config?.skills.overrides ?? {},
            skills,
          }, argv);
        } else {
          const overrideNames = Object.keys(loaded.config?.skills.overrides ?? {});
          printJson({
            defaultMode: loaded.config?.skills.defaultMode ?? "auto",
            auto: skills.filter((skill) => skill.mode === "auto").map((skill) => skill.skillName),
            manual: skills.filter((skill) => skill.mode === "manual").map((skill) => skill.skillName),
            disabled: skills.filter((skill) => skill.mode === "disabled").map((skill) => skill.skillName),
            overrides: overrideNames.slice(0, 100),
            ...(overrideNames.length > 100 ? { overrideCount: overrideNames.length, overridesTruncated: true } : {}),
          }, argv);
        }
      }
      return 0;
    }
    usage();
    return command === "help" || command === "--help" || command === "-h" ? 0 : 2;
  } catch (error) {
    console.error(`NG  ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
