#!/usr/bin/env node
import {
  fail,
  firstNonEmpty,
  loadNexusDotenv,
  parseArgs
} from "../lib/cli-common.mjs";
import {
  buildRepoCheckReport,
  loadWorkspaceManifest,
  resolveBitwardenProjectState,
  resolveRepoRoot,
  resolveWorkspaceRoot,
  runRepoSync,
  selectRepoEntries
} from "../lib/workspace-bitwarden.mjs";
import { loadSecretSettings, SecretResolutionError } from "../../../src/config/secret-resolver.mjs";

function usage() {
  console.log(`Usage:
  nexusctl bitwarden repos [--json] [--pretty]
  nexusctl bitwarden list-mappings [<repo|all>] [--json] [--pretty]
  nexusctl bitwarden check [<repo|all>] [--json] [--pretty] [--include-optional <true|false>]
  nexusctl bitwarden sync <repo|all> [--json] [--pretty] [--verbose] [--project-id <id>] [--account <keychain-account>]
  nexusctl bitwarden doctor [--json] [--pretty]

Secrets are added and changed in Bitwarden; Nexus only reads them.

Examples:
  nexusctl bitwarden check all
  nexusctl bitwarden check <repo>
  nexusctl bitwarden sync <repo>
  nexusctl bitwarden list-mappings <repo> --json
`);
}

function printJson(value, flags) {
  console.log(JSON.stringify(value, null, flags?.pretty === "true" ? 2 : 0));
}

function parseBooleanFlag(raw, name) {
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  fail(`Invalid boolean for --${name}: ${raw}`);
}

function printRepoList(entries) {
  for (const entry of entries) {
    console.log(`${entry.id}\t${entry.mode}\t${entry.description}`);
  }
}

function printMappings(entries) {
  for (const entry of entries) {
    console.log(`[${entry.id}] ${entry.mode}`);
    if (entry.sync) {
      const args = [...(entry.sync.args ?? [])].join(" ");
      console.log(`sync: ${entry.sync.runner ?? "bash"} ${entry.sync.script}${args ? ` ${args}` : ""}`);
    } else {
      console.log("sync: runtime-direct");
    }
    for (const mapping of entry.mappings ?? []) {
      const requiredLabel = mapping.required === false ? "optional" : "required";
      console.log(`${mapping.envKey} <- ${mapping.bitwardenKey} (${mapping.target}; ${requiredLabel})`);
    }
    console.log("");
  }
}

function printCheckReport(reports) {
  for (const report of reports) {
    const status = report.complete ? "ok" : "missing";
    console.log(`[${report.repo}] ${status}`);
    console.log(`mode: ${report.mode}`);
    console.log(`required: ${report.requiredCount}`);
    console.log(`optional: ${report.optionalCount}`);
    if (report.syncConfigured) {
      console.log("sync: configured");
    } else {
      console.log("sync: runtime-direct");
    }
    if (report.missingRequired.length === 0) {
      console.log("missing required: 0");
    } else {
      console.log("missing required:");
      for (const mapping of report.missingRequired) {
        console.log(`- ${mapping.bitwardenKey} -> ${mapping.envKey} (${mapping.target})`);
      }
    }
    if (report.missingOptional.length > 0) {
      console.log("missing optional:");
      for (const mapping of report.missingOptional) {
        console.log(`- ${mapping.bitwardenKey} -> ${mapping.envKey} (${mapping.target})`);
      }
    }
    console.log("");
  }
}

function printSyncResults(results, verbose) {
  for (const result of results) {
    console.log(`[${result.repo}] ${result.status}`);
    if (result.reason) {
      console.log(`reason: ${result.reason}`);
    }
    if (verbose && result.scriptPath) {
      console.log(`scriptPath: ${result.scriptPath}`);
    }
    if (verbose && result.exitCode !== undefined) {
      console.log(`exitCode: ${result.exitCode ?? "unavailable"}`);
    }
    console.log("");
  }
}

function printDoctor(payload) {
  console.log(`available: ${payload.available}`);
  if (payload.failure) {
    console.log(`failure: ${payload.failure.code}`);
    console.log(payload.failure.message);
  }
  console.log(`projectId: ${payload.projectId ?? ""}`);
  console.log(`keychainAccount: ${payload.account ?? ""}`);
  console.log(`executable: ${payload.executable}`);
  console.log(`secretCount: ${payload.secretCount ?? "unavailable"}`);
  console.log(`nexusHome: ${payload.nexusHome}`);
  console.log(`workspaceRoot: ${payload.workspaceRoot}`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const subcommand = positional[0];
  if (!subcommand) {
    usage();
    process.exit(0);
  }

  const { nexusHome, dotenv } = loadNexusDotenv();
  // Only existing project-projection commands depend on the private inventory.
  const manifest = ["repos", "list-mappings", "check", "missing", "sync"].includes(subcommand) ? loadWorkspaceManifest() : null;
  const repoRoot = resolveRepoRoot();
  const workspaceRoot = resolveWorkspaceRoot(repoRoot);
  const outputJson = parseBooleanFlag(firstNonEmpty(flags.json, "false"), "json");

  if (subcommand === "repos") {
    const entries = manifest.repos;
    if (outputJson) {
      printJson(entries, flags);
      return;
    }
    printRepoList(entries);
    return;
  }

  if (subcommand === "list-mappings") {
    const repoSelector = positional[1] ?? "all";
    const entries = selectRepoEntries(manifest, repoSelector);
    if (outputJson) {
      printJson(entries, flags);
      return;
    }
    printMappings(entries);
    return;
  }

  if (subcommand === "check" || subcommand === "missing") {
    const repoSelector = positional[1] ?? "all";
    const includeOptional = parseBooleanFlag(firstNonEmpty(flags["include-optional"], "false"), "include-optional");
    const entries = selectRepoEntries(manifest, repoSelector);
    const state = resolveBitwardenProjectState(dotenv);
    if (!state.available) {
      const payload = {
        status: "unavailable",
        available: false,
        repos: entries.map((entry) => entry.id),
        failure: { code: state.failure.code, message: state.failure.message }
      };
      if (outputJson) {
        printJson(payload, flags);
      } else {
        console.log(`unavailable: ${payload.failure.code}`);
        console.log(payload.failure.message);
      }
      process.exitCode = 2;
      return;
    }
    const reports = buildRepoCheckReport(entries, state.secretItems, { includeOptional });
    process.exitCode = reports.some((report) => !report.complete) ? 1 : 0;
    if (outputJson) {
      printJson(reports, flags);
      return;
    }
    printCheckReport(reports);
    return;
  }

  if (subcommand === "sync") {
    const repoSelector = positional[1];
    if (!repoSelector) {
      fail("sync requires <repo|all>");
    }
    const settings = loadSecretSettings(dotenv);
    if (settings.provider !== "bitwarden") fail("Bitwarden is not the configured secret provider");
    const projectId = settings.projectId;
    if (flags["project-id"] && flags["project-id"] !== projectId) fail("Project does not match configured provider");
    const account = settings.accessToken.source === "keychain" ? settings.accessToken.account : undefined;
    if (flags.account && flags.account !== account) fail("Account does not match configured provider");
    const entries = selectRepoEntries(manifest, repoSelector);
    const results = entries.map((entry) => runRepoSync(entry, { workspaceRoot, projectId, account }));
    const failed = results.filter((result) => result.status === "failed");
    if (outputJson) {
      printJson(results, flags);
    } else {
      printSyncResults(results, flags.verbose === "true");
    }
    if (failed.length > 0) {
      process.exit(1);
    }
    return;
  }

  if (subcommand === "doctor") {
    const state = resolveBitwardenProjectState(dotenv);
    const payload = {
      projectId: state.projectId,
      account: state.account,
      executable: state.executable,
      available: state.available,
      accessTokenSource: state.accessTokenSource,
      secretCount: state.available ? state.secretCount : null,
      failure: state.failure ? { code: state.failure.code, message: state.failure.message } : null,
      nexusHome,
      workspaceRoot
    };
    process.exitCode = state.available ? 0 : 2;
    if (outputJson) {
      printJson(payload, flags);
      return;
    }
    printDoctor(payload);
    return;
  }

  usage();
  process.exit(2);
}

main().catch((error) => {
  fail(error instanceof SecretResolutionError ? error.message : "Bitwarden operation failed");
});
