#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHA = /^[a-f0-9]{40}$/;

export function parseSwitchArgs(argv) {
  const args = [...argv];
  let candidate = null;
  let revision = null;
  let delaySeconds = 5;
  let confirm = false;
  let home = process.env.NEXUS_HOME || path.join(process.env.HOME || "", ".nexus");
  let expected = null;
  let logDir = null;
  let runWorker = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--revision") revision = args[++i] ?? null;
    else if (arg === "--delay") {
      const raw = args[++i] ?? "";
      if (!/^\d+$/.test(raw)) throw new Error("invalid_delay");
      delaySeconds = Number(raw);
    } else if (arg === "--confirm") confirm = (args[++i] ?? "") === "true";
    else if (arg === "--home") home = args[++i] ?? home;
    else if (arg === "--expected") expected = args[++i] ?? null;
    else if (arg === "--log-dir") logDir = args[++i] ?? null;
    else if (arg === "--worker") runWorker = true;
    else if (!arg.startsWith("-") && candidate === null) candidate = arg;
    else throw new Error(`unexpected_argument:${arg}`);
  }

  if (!confirm) throw new Error("confirm_true_required");
  if (!candidate || !revision || !SHA.test(revision)) throw new Error("invalid_candidate_or_revision");
  if (!Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > 60) throw new Error("invalid_delay");
  if (!home) throw new Error("missing_nexus_home");

  return { candidate, revision, delaySeconds, home, expected, logDir, runWorker };
}

export function validateSwitchPaths({ home, candidate, expected }) {
  const homeAbs = fs.realpathSync(home);
  const releasesDir = fs.realpathSync(path.join(homeAbs, "runtime", "releases"));
  const candidateAbs = fs.realpathSync(candidate);
  if (path.dirname(candidateAbs) !== releasesDir) throw new Error("candidate_outside_releases");
  const currentLink = path.join(homeAbs, "runtime", "current");
  const activeAbs = fs.realpathSync(currentLink);
  const expectedAbs = expected ? fs.realpathSync(expected) : activeAbs;
  if (activeAbs !== expectedAbs) throw new Error("active_release_mismatch");
  if (candidateAbs === activeAbs) throw new Error("candidate_already_active");
  for (const rel of ["bin/nexusctl", "scripts/runtime-release.mjs"]) {
    const file = path.join(candidateAbs, rel);
    if (!fs.existsSync(file)) throw new Error(`missing_candidate_file:${rel}`);
  }
  return { homeAbs, candidateAbs, expectedAbs, currentLink };
}

function readMigrationFiles(root) {
  const dir = path.join(root, "src", "storage", "migrations");
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir).filter((name) => /^[0-9]{3}_.+\.sql$/.test(name)).sort();
  return new Map(entries.map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
}

export function inspectMigrationDiff(fromRoot, toRoot) {
  const from = readMigrationFiles(fromRoot);
  const to = readMigrationFiles(toRoot);
  if (!from || !to) return null;
  const added = [];
  const removed = [];
  const modified = [];
  for (const [name, sql] of to.entries()) {
    if (!from.has(name)) added.push(name);
    else if (from.get(name) !== sql) modified.push(name);
  }
  for (const name of from.keys()) {
    if (!to.has(name)) removed.push(name);
  }
  return { added, removed, modified, downgradeWarning: removed.length > 0 || modified.length > 0 };
}

function readBuildSummary(root) {
  const file = path.join(root, "dist", "runtime-build.json");
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return { version: data.version ?? null, revision: data.revision ?? null };
  } catch {
    return null;
  }
}

function writeStatus(statusFile, payload) {
  fs.mkdirSync(path.dirname(statusFile), { recursive: true });
  const tmp = `${statusFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statusFile);
}

export function executeSwitchSequence(
  { homeAbs, candidateAbs, expectedAbs, currentLink, revision, delaySeconds, statusFile },
  deps = {}
) {
  const sleep = deps.sleep ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const exec = deps.exec ?? ((cmd, args, env) => {
    const result = spawnSync(cmd, args, {
      stdio: "inherit",
      env: { ...process.env, ...env }
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${path.basename(cmd)} ${args.join(" ")} exited ${result.status}`);
  });
  const readCurrent = deps.readCurrent ?? (() => fs.realpathSync(currentLink));
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.log ?? ((msg) => console.log(msg));
  const warn = deps.warn ?? ((msg) => console.error(msg));

  const startedAt = now();
  const baseStatus = {
    from: expectedAbs,
    to: candidateAbs,
    revision,
    startedAt,
    pid: process.pid
  };

  if (delaySeconds > 0) {
    writeStatus(statusFile, { ...baseStatus, status: "waiting", delaySeconds });
    sleep(delaySeconds * 1000);
  }

  let step = "recheck";
  let migrations = null;
  let versionTransition = null;
  try {
    if (readCurrent() !== expectedAbs) {
      throw new Error("active_release_changed_before_stop");
    }

    // Reject an unusable candidate while the current Host is still serving.
    step = "check";
    writeStatus(statusFile, { ...baseStatus, status: "running", step });
    exec(
      process.execPath,
      [fileURLToPath(new URL("runtime-release.mjs", import.meta.url)), "check", homeAbs, candidateAbs, revision],
      { NEXUS_HOME: homeAbs }
    );

    const fromBuild = readBuildSummary(expectedAbs);
    const toBuild = readBuildSummary(candidateAbs);
    if (fromBuild || toBuild) {
      versionTransition = { from: fromBuild, to: toBuild };
      log(JSON.stringify({ event: "release_transition", ...versionTransition }));
    }
    migrations = inspectMigrationDiff(expectedAbs, candidateAbs);
    if (migrations) {
      log(JSON.stringify({ event: "schema_migrations_diff", ...migrations }));
      if (migrations.downgradeWarning) {
        warn(
          `WARNING: schema_migrations differ incompatibly (removed: ${migrations.removed.length}, modified: ${migrations.modified.length}). Verify database compatibility before continuing.`
        );
      }
    }

    step = "stop";
    writeStatus(statusFile, { ...baseStatus, status: "running", step, ...(versionTransition ? { versionTransition } : {}), ...(migrations ? { migrations } : {}) });
    exec(path.join(expectedAbs, "bin/nexusctl"), ["stop"], { NEXUS_HOME: homeAbs });

    step = "activate";
    writeStatus(statusFile, { ...baseStatus, status: "running", step, ...(versionTransition ? { versionTransition } : {}), ...(migrations ? { migrations } : {}) });
    exec(
      process.execPath,
      [
        path.join(candidateAbs, "scripts/runtime-release.mjs"),
        "activate",
        homeAbs,
        candidateAbs,
        revision,
        expectedAbs
      ],
      { NEXUS_HOME: homeAbs }
    );

    step = "ensure";
    writeStatus(statusFile, { ...baseStatus, status: "running", step, ...(versionTransition ? { versionTransition } : {}), ...(migrations ? { migrations } : {}) });
    exec(path.join(candidateAbs, "bin/nexusctl"), ["ensure"], { NEXUS_HOME: homeAbs });

    const done = {
      ...baseStatus,
      status: "succeeded",
      step: "done",
      finishedAt: now(),
      ...(versionTransition ? { versionTransition } : {}),
      ...(migrations ? { migrations } : {})
    };
    writeStatus(statusFile, done);
    return done;
  } catch (error) {
    const failed = {
      ...baseStatus,
      status: "failed",
      step,
      finishedAt: now(),
      error: error instanceof Error ? error.message : String(error)
    };
    // A failed activation that left the pointer unchanged has not started the
    // candidate, so the previous Host can safely resume. Later failures keep
    // the explicit recovery path.
    if (step === "activate") {
      try {
        if (readCurrent() === expectedAbs) {
          exec(path.join(expectedAbs, "bin/nexusctl"), ["ensure"], { NEXUS_HOME: homeAbs });
          failed.previousRestarted = true;
        }
      } catch (restartError) {
        failed.previousRestarted = false;
        failed.restartError = restartError instanceof Error ? restartError.message : String(restartError);
      }
    }
    writeStatus(statusFile, failed);
    throw error;
  }
}

async function main() {
  const opts = parseSwitchArgs(process.argv.slice(2));
  const paths = validateSwitchPaths(opts);
  const logDir = opts.logDir || path.join(paths.homeAbs, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const statusFile = path.join(logDir, "switch-release-latest.json");

  if (!opts.runWorker) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const logFile = path.join(logDir, `switch-release-${opts.revision.slice(0, 12)}-${stamp}.log`);
    const logFd = fs.openSync(logFile, "a", 0o600);
    const workerArgs = [
      fileURLToPath(import.meta.url),
      paths.candidateAbs,
      "--revision",
      opts.revision,
      "--delay",
      String(opts.delaySeconds),
      "--home",
      paths.homeAbs,
      "--expected",
      paths.expectedAbs,
      "--log-dir",
      logDir,
      "--confirm",
      "true",
      "--worker"
    ];
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, workerArgs, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, NEXUS_HOME: paths.homeAbs }
    });
    fs.closeSync(logFd);
    child.unref();
    console.log(
      JSON.stringify({
        status: "scheduled",
        pid: child.pid,
        from: paths.expectedAbs,
        to: paths.candidateAbs,
        revision: opts.revision,
        delaySeconds: opts.delaySeconds,
        logFile,
        statusFile
      })
    );
    return;
  }

  executeSwitchSequence({
    ...paths,
    revision: opts.revision,
    delaySeconds: opts.delaySeconds,
    statusFile
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
