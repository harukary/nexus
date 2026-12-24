import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const bundle = "/Applications/Google Chrome.app";
const startupMs = 20_000;
export const DEFAULT_PROFILE_ID = "nexus";
const profilePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ownerPattern = /^[a-zA-Z0-9_-]{1,96}$/;
const processSchema = z.object({ pid: z.number().int().positive(), start: z.string().min(1).max(40) }).strict();
const stateSchema = z.object({
  version: z.literal(1),
  runtime: z.object({
    generation: z.string().uuid(),
    // "login" is only read from state written before login and automation shared one Chrome.
    mode: z.enum(["login", "automation"]),
    requestedAt: z.number().int().nonnegative(), process: processSchema.nullable()
  }).strict().nullable(),
  leases: z.array(z.object({ owner: z.string().regex(ownerPattern), generation: z.string().uuid() }).strict()).max(256)
}).strict().refine(s => new Set(s.leases.map(l => l.owner)).size === s.leases.length &&
  s.leases.every(l => s.runtime?.mode === "automation" && l.generation === s.runtime.generation));

export class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new ProfileError(code, message); };

export function validateProfileId(id) {
  if (typeof id !== "string" || id.length > 48 || !profilePattern.test(id)) {
    fail("PROFILE_INVALID_ID", "Use a lowercase profile ID of up to 48 letters, digits and hyphens.");
  }
  return id;
}
function validateOwner(owner) {
  if (typeof owner !== "string" || !ownerPattern.test(owner)) fail("PROFILE_INVALID_OWNER", "Invalid session owner.");
}
function statMaybe(file) {
  try { return fs.lstatSync(file); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
function checkPrivate(stat, isDirectory) {
  if (!(isDirectory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    fail("PROFILE_UNSAFE_PATH", "Managed profile metadata must be private, owned by the current user and not a symlink.");
  }
}
export function privateDir(dir, create = false) {
  if (!statMaybe(dir) && create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  const stat = statMaybe(dir);
  if (!stat) return false;
  checkPrivate(stat, true);
  return true;
}
function readState(file) {
  const stat = statMaybe(file);
  if (!stat) fail("PROFILE_STATE_INVALID", "Managed profile metadata is missing.");
  checkPrivate(stat, false);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    checkPrivate(stat, false);
    if (stat.size > 65_536) fail("PROFILE_STATE_INVALID", "Managed profile metadata exceeds its size limit.");
    try { return stateSchema.parse(JSON.parse(fs.readFileSync(fd, "utf8"))); }
    catch { fail("PROFILE_STATE_INVALID", "Managed profile metadata is invalid; no recovery mutation was made."); }
  } finally { fs.closeSync(fd); }
}
function writeState(file, state) {
  const validated = stateSchema.parse(state);
  const temp = path.join(path.dirname(file), ".state-" + randomUUID());
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(validated) + "\n");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { if (statMaybe(temp)) fs.unlinkSync(temp); }
}

// lockf uses BSD flock on the inherited descriptor. The parent keeps that
// descriptor open for the entire operation; exit/crash releases the OS lock.
export async function withLock(file, action, {wait=true}={}) {
  if (!["darwin", "linux"].includes(process.platform)) fail("PROFILE_LOCK_FAILED", "Browser locking is supported on macOS and Linux.");
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    checkPrivate(fs.fstatSync(fd), false);
    const mac = process.platform === "darwin";
    const child = spawn(mac ? "/usr/bin/lockf" : "/usr/bin/flock", mac ? ["-s", "-t", wait?"30":"0", "3"] : ["-w", wait?"30":"0", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd]
    });
    const [code] = await once(child, "exit");
    if (code !== 0) fail(code === 75 ? "PROFILE_BUSY" : "PROFILE_LOCK_FAILED", "Could not obtain the managed browser lock.");
    return await action();
  } finally { fs.closeSync(fd); }
}

const psEnv = { LC_ALL: "C", TZ: "UTC" };
function runSystem(exe, args, env = psEnv) {
  const result = spawnSync(exe, args, {
    env, encoding: "utf8", timeout: 4000, maxBuffer: 256 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.error || result.signal || (result.status !== 0 && (result.status !== 1 || result.stderr.trim()))) {
    fail("PROFILE_INSPECTION_FAILED", "Could not verify the local browser process or listener.");
  }
  return result.stdout;
}
const identityArgs = pid => ["-ww", "-p", String(pid), "-o", "uid=", "-o", "lstart=", "-o", "command="];
function inspect(pid) {
  const raw = runSystem("/bin/ps", identityArgs(pid)).trim();
  if (!raw) return null;
  const match = raw.match(/^(\d+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.+)$/);
  if (!match) fail("PROFILE_INSPECTION_FAILED", "Could not parse the local process identity.");
  // macOS ps truncates non-final columns even with -ww. Read the executable separately.
  const executable = runSystem("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="]).trim();
  if (!executable) return null;
  return { pid, uid: Number(match[1]), start: match[2], command: match[3], executable, raw };
}
function chromePids() {
  const raw = runSystem("/usr/bin/pgrep", ["-u", String(process.getuid()), "-x", "Google Chrome"]).trim();
  if (!raw) return [];
  const pids = raw.split(/\s+/).map(Number);
  if (pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) fail("PROFILE_INSPECTION_FAILED", "Could not enumerate Chrome processes.");
  return pids;
}
// Chrome reports navigator.webdriver=true for --remote-debugging-port=0, which
// makes sites refuse sign-in. Derive a fixed port from the launch generation so
// the expected command line stays reproducible without extending saved state.
export const debuggingPort = generation => 20_000 + Number.parseInt(generation.slice(0, 8), 16) % 20_000;
function chromeArgs(dir, runtime) {
  return ["--user-data-dir=" + dir, "--profile-directory=Default", "--no-first-run", "--no-default-browser-check",
    "--nexus-browser-generation=" + runtime.generation,
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + debuggingPort(runtime.generation),
    "about:blank"];
}
function expectedCommand(dir, runtime) {
  return [chrome, ...chromeArgs(dir, runtime)].join(" ");
}
function sameProcess(a, b) { return a?.pid === b.pid && a?.start === b.start; }

function singleton(dir) {
  const file = path.join(dir, "SingletonLock");
  const stat = statMaybe(file);
  if (!stat) return null;
  if (!stat.isSymbolicLink() || stat.uid !== process.getuid()) fail("PROFILE_CONFLICT", "Chrome profile lock is not recognized.");
  const value = fs.readlinkSync(file).match(/^(.*)-([1-9]\d*)$/);
  if (!value || value[1] !== os.hostname() || !Number.isSafeInteger(Number(value[2]))) {
    fail("PROFILE_CONFLICT", "Chrome profile is locked by an unknown host or process.");
  }
  return Number(value[2]);
}
function findOwnedProcess(profile) {
  const { state: { runtime }, dir } = profile;
  const singletonPid = singleton(dir);
  const pids = new Set(chromePids());
  if (runtime?.process) pids.add(runtime.process.pid);
  if (singletonPid) pids.add(singletonPid);
  const owned = [];
  let singletonAlive = false;
  for (const pid of pids) {
    const p = inspect(pid);
    if (!p) continue;
    if (pid === singletonPid) singletonAlive = true;
    const expected = runtime && expectedCommand(dir, runtime);
    if (p.uid === process.getuid() && p.executable === chrome && p.command === expected) {
      if (runtime.process && !sameProcess(p, runtime.process)) fail("PROFILE_CONFLICT", "Chrome process identity changed.");
      owned.push(p);
    } else if (pid === singletonPid || p.command.includes("--user-data-dir=" + dir)) {
      fail("PROFILE_CONFLICT", "Another process is using this managed Chrome profile.");
    }
  }
  // After a crash Chrome can leave SingletonLock pointing to a dead PID.
  // A newly launched, verified generation may be visible before Chrome
  // replaces that lock. Only allow this transition during startup: observe()
  // still refuses readiness until the lock matches the owned process.
  const staleDuringStartup = singletonPid && !singletonAlive && runtime && Date.now() - runtime.requestedAt < startupMs;
  if (owned.length > 1 || (owned.length === 1 && singletonPid && singletonPid !== owned[0].pid && !staleDuringStartup)) {
    fail("PROFILE_CONFLICT", "Chrome ownership is ambiguous.");
  }
  return { process: owned[0] ?? null, singletonPid };
}

export function verifyLoopbackListeners(raw, pid, port) {
  if (!raw.trim()) return false;
  let owner = null, listeners = 0;
  for (const line of raw.trim().split("\n")) {
    if (line.startsWith("p")) owner = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    if (owner !== pid || !["n127.0.0.1:" + port, "n[::1]:" + port].includes(line)) {
      fail("PROFILE_ENDPOINT_UNSAFE", "Debugger is not an exclusively owned loopback listener.");
    }
    listeners++;
  }
  return listeners > 0;
}
function checkListener(pid, port) {
  return verifyLoopbackListeners(runSystem("/usr/sbin/lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpn"]), pid, port);
}
function readVersion(port) {
  return new Promise(resolve => {
    const request = http.get({ host: "127.0.0.1", port, path: "/json/version", agent: false }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        data += chunk;
        if (data.length > 16_384) request.destroy();
      });
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
      res.on("error", () => resolve(null));
    });
    const timer = setTimeout(() => { request.destroy(); resolve(null); }, 1500);
    request.on("close", () => clearTimeout(timer));
    request.on("error", () => resolve(null));
  });
}
// Chrome writes no DevToolsActivePort for a fixed port; ownership rests on the
// listener PID and the process identity around the version request.
function openTab(port) {
  return new Promise(resolve => {
    const request = http.request({ host: "127.0.0.1", port, path: "/json/new?about:blank", method: "PUT", agent: false, timeout: 4000 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
    request.on("close", () => resolve(false));
    request.end();
  });
}
async function readyEndpoint(proc, port) {
  if (!checkListener(proc.pid, port)) return null;
  const version = await readVersion(port);
  if (!version) return null;
  const prefix = "ws://127.0.0.1:" + port + "/devtools/browser/";
  if (!String(version.webSocketDebuggerUrl).startsWith(prefix) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(version.webSocketDebuggerUrl.slice(prefix.length))) {
    fail("PROFILE_ENDPOINT_UNSAFE", "Debugger response does not match this Chrome generation.");
  }
  const current = inspect(proc.pid);
  if (!sameProcess(current, proc) || current.raw !== proc.raw || current.executable !== chrome || !checkListener(proc.pid, port)) return null;
  return { port };
}
async function observe(profile) {
  const runtime = profile.state.runtime;
  const { process: proc, singletonPid } = findOwnedProcess(profile);
  const starting = runtime && !runtime.process && Date.now() - runtime.requestedAt < startupMs;
  if (!proc) return { status: starting ? "starting" : "stopped" };
  if (singletonPid !== proc.pid) return { status: "starting", proc };
  const endpoint = await readyEndpoint(proc, debuggingPort(runtime.generation));
  return endpoint ? { status: "running", proc, ...endpoint } : { status: "unreachable", proc };
}
function publicStatus(id, profile, observed) {
  return { id, status: observed.status, activeSessions: profile?.state.leases.length ?? 0 };
}
function recordProcess(profile, proc) {
  if (!profile.state.runtime.process) {
    profile.state.runtime.process = { pid: proc.pid, start: proc.start };
    writeState(profile.file, profile.state);
  }
}
function chromeEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ["HOME", "USER", "LOGNAME", "TMPDIR", "PATH", "LANG", "__CF_USER_TEXT_ENCODING"].includes(key) || key.startsWith("LC_")));
}
function requireChrome() {
  try { fs.accessSync(chrome, fs.constants.X_OK); }
  catch { fail("PROFILE_CHROME_MISSING", "Install ordinary stable Google Chrome in /Applications."); }
}
async function launch(profile) {
  requireChrome();
  const runtime = { generation: randomUUID(), mode: "automation", requestedAt: Date.now(), process: null };
  profile.state.runtime = runtime;
  writeState(profile.file, profile.state); // durable intent before process creation
  const child = spawn(chrome, chromeArgs(profile.dir, runtime), {
    detached: true, stdio: "ignore", env: chromeEnvironment()
  });
  await once(child, "spawn");
  child.unref();
  for (let i = 0; Date.now() - runtime.requestedAt < startupMs; i++) {
    const observed = await observe(profile);
    if (observed.proc) {
      if (observed.proc.pid !== child.pid) fail("PROFILE_CONFLICT", "Chrome launch did not retain the requested process.");
      recordProcess(profile, observed.proc);
      if (observed.status === "running") return observed;
    }
    if (child.exitCode !== null || child.signalCode !== null) fail("PROFILE_START_FAILED", "Chrome exited before becoming ready.");
    await sleep(i < 4 ? 100 : 250);
  }
  fail("PROFILE_START_UNCERTAIN", "Chrome readiness was not confirmed. Inspect profile status before retrying.");
}

// Ask the exact native application to terminate normally. Hold its NSRunningApplication
// object while rechecking the process identity, so a different instance is not targeted.
// No process-wide kill, forced termination or Apple Events to the default Chrome.
function requestQuit(proc) {
  const script = `ObjC.import("AppKit");
    // Chrome's singleton lock may exist before the native app finishes launching.
    // Wait only for readiness; the termination request below is issued at most once.
    let app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${proc.pid});
    for (let i = 0; i < 50 && (app.isNil() || !app.isFinishedLaunching); i++) {
      $.NSThread.sleepForTimeInterval(0.1);
      app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${proc.pid});
    }
    if (app.isNil() || app.isTerminated || !app.isFinishedLaunching || ObjC.unwrap(app.bundleURL.path) !== ${JSON.stringify(bundle)}) {
      false;
    } else {
      const task = $.NSTask.alloc.init;
      task.launchPath = "/bin/ps";
      task.arguments = ${JSON.stringify(identityArgs(proc.pid))};
      task.environment = ${JSON.stringify(psEnv)};
      const pipe = $.NSPipe.pipe;
      task.standardOutput = pipe;
      task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
      task.launch;
      const bytes = pipe.fileHandleForReading.readDataToEndOfFile;
      task.waitUntilExit;
      const identity = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding));
      task.terminationStatus === 0 && identity.trim() === ${JSON.stringify(proc.raw)} &&
        !app.isTerminated && Boolean(app.terminate);
    }`;
  const result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
    env: chromeEnvironment(), encoding: "utf8", timeout: 10_000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"]
  });
  return result.status === 0 && result.stdout.trim() === "true";
}

export class ChromeProfiles {
  constructor(nexusHome) {
    if (process.platform !== "darwin") fail("PROFILE_UNSUPPORTED_PLATFORM", "Managed authenticated Chrome profiles currently support macOS only.");
    this.home = path.resolve(nexusHome);
  }
  #root(create = false) {
    if (!statMaybe(this.home)) {
      if (!create) return null;
      fail("PROFILE_HOME_MISSING", "Initialize NEXUS_HOME with nexusctl setup first.");
    }
    const root = path.join(fs.realpathSync(this.home), "browser");
    if (!privateDir(root, create)) return null;
    const profiles = path.join(root, "profiles");
    if (!privateDir(profiles, create)) return null;
    const locks = path.join(root, "locks");
    if (create) privateDir(locks, true);
    return { profiles, locks };
  }
  #read(root, id) {
    const folder = path.join(root.profiles, id);
    if (!privateDir(folder)) return null;
    const dir = path.join(folder, "chrome"), file = path.join(folder, "state.json");
    if (!privateDir(dir) || !statMaybe(file)) fail("PROFILE_STATE_INVALID", "Managed profile is incomplete.");
    return { folder, dir, file, state: readState(file) };
  }
  #create(root, id) {
    const folder = path.join(root.profiles, id);
    const temp = fs.mkdtempSync(path.join(root.profiles, ".create-"));
    try {
      fs.mkdirSync(path.join(temp, "chrome"), { mode: 0o700 });
      writeState(path.join(temp, "state.json"), { version: 1, runtime: null, leases: [] });
      fs.renameSync(temp, folder);
    } finally { if (statMaybe(temp)) fs.rmSync(temp, { recursive: true }); }
    return this.#read(root, id);
  }
  async #locked(id, action) {
    validateProfileId(id);
    const root = this.#root(true);
    return withLock(path.join(root.locks, id + ".lock"), () => action(root, this.#read(root, id)));
  }
  async status(id) {
    validateProfileId(id);
    let profile;
    try {
      const root = this.#root();
      profile = root && this.#read(root, id);
      return profile ? publicStatus(id, profile, await observe(profile)) : publicStatus(id, null, { status: "absent" });
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      return { ...publicStatus(id, profile, { status: "error" }), code: e.code };
    }
  }
  async list() {
    const root = this.#root();
    if (!root) return [];
    const ids = fs.readdirSync(root.profiles).filter(id => id.length <= 48 && profilePattern.test(id)).sort();
    return Promise.all(ids.map(id => this.status(id)));
  }
  async login(id) {
    validateProfileId(id);
    if (id !== DEFAULT_PROFILE_ID) fail("PROFILE_RETIRED", "Only the nexus profile can be used for login.");
    return this.#locked(id, async (root, existing) => {
      requireChrome();
      const profile = existing ?? this.#create(root, id);
      // Sign-in uses the same Chrome as automation, so attached sessions stay.
      let observed = await observe(profile);
      if (observed.status === "stopped") {
        if (profile.state.leases.length) fail("PROFILE_BUSY", "Reconcile the previous generation's sessions before starting Chrome.");
        observed = await launch(profile);
      } else {
        if (observed.status !== "running") fail("PROFILE_NOT_READY", "Chrome is starting or unreachable. Inspect profile status before retrying.");
        recordProcess(profile, observed.proc);
        if (!await openTab(observed.port)) fail("PROFILE_TAB_UNCONFIRMED", "A sign-in tab was not confirmed. Check the Chrome window before retrying.");
      }
      return publicStatus(id, profile, observed);
    });
  }
  /** Internal session lease: an intentional first open may start Chrome.
   * The caller must close its own daemon/targets before releasing this lease.
   * A missing target or failed mutation must never silently reopen a session. */
  async acquire(id, owner, { start = false } = {}) {
    validateProfileId(id);
    validateOwner(owner);
    if (start && id !== DEFAULT_PROFILE_ID) fail("PROFILE_RETIRED", "Only the nexus profile can start new sessions.");
    return this.#locked(id, async (root, existingProfile) => {
      const profile = existingProfile ?? (start && id === DEFAULT_PROFILE_ID ? this.#create(root, id) : null);
      if (!profile) fail("PROFILE_NOT_FOUND", "The managed profile does not exist.");
      const existing = profile.state.leases.find(l => l.owner === owner);
      let observed = await observe(profile);
      if (existing) {
        if (observed.status !== "running") fail("PROFILE_SESSION_LOST", "The attached Chrome generation is no longer available. Close or reconcile that session explicitly.");
        return { port: observed.port, generation: existing.generation };
      }
      if (!start) fail("PROFILE_SESSION_MISSING", "An intentional first open is required.");
      if (observed.status === "stopped") {
        if (profile.state.leases.length) fail("PROFILE_BUSY", "Reconcile the previous generation's sessions before starting Chrome.");
        observed = await launch(profile);
      }
      if (observed.status !== "running") fail("PROFILE_NOT_READY", "Chrome is starting or unreachable. Inspect profile status before retrying.");
      const runtime = profile.state.runtime;
      if (!runtime.process) runtime.process = { pid: observed.proc.pid, start: observed.proc.start };
      if (profile.state.leases.length >= 256) fail("PROFILE_BUSY", "The managed profile has reached its session limit.");
      profile.state.leases.push({ owner, generation: runtime.generation });
      writeState(profile.file, profile.state);
      return { port: observed.port, generation: runtime.generation };
    });
  }
  async leaseGeneration(id, owner) {
    validateOwner(owner);
    return this.#locked(id, (_root, profile) => profile?.state.leases.find(l => l.owner === owner)?.generation ?? null);
  }
  async release(id, owner, generation) {
    validateOwner(owner);
    return this.#locked(id, async (_root, profile) => {
      if (!profile) return false;
      const lease = profile.state.leases.find(l => l.owner === owner);
      if (!lease) return false;
      if (lease.generation !== generation) fail("PROFILE_SESSION_CHANGED", "The session generation changed; no lease was released.");
      // Keep the final lease until normal shutdown has been verified. The
      // same profile lock excludes a concurrent acquire during shutdown.
      if (profile.state.leases.length === 1) await this.#stopProfile(id, profile);
      profile.state.leases = profile.state.leases.filter(l => l.owner !== owner);
      writeState(profile.file, profile.state);
      return true;
    });
  }
  async stop(id) {
    return this.#locked(id, async (_root, profile) => {
      if (!profile) return publicStatus(id, null, { status: "absent" });
      if (profile.state.leases.length) fail("PROFILE_BUSY", "Close attached sessions before stopping Chrome.");
      return this.#stopProfile(id, profile);
    });
  }
  async #stopProfile(id, profile) {
      let observed = await observe(profile);
      if (observed.status === "stopped") return publicStatus(id, profile, observed);
      if (!observed.proc) fail("PROFILE_START_UNCERTAIN", "Chrome launch is not yet resolved.");
      const proc = observed.proc;
      recordProcess(profile, proc);
      const requested = requestQuit(proc);
      // A close request is not proof of termination. Never force-kill or retry it.
      // The command/executable/singleton observations are separate OS reads and
      // can briefly disagree as Chrome exits. Only repeat the observation after
      // requesting quit of the already verified process; do not relax ownership
      // checks or start a different process on an ambiguous result.
      let observationError;
      for (let i = 0; i < 40; i++) {
        try {
          observed = await observe(profile);
          observationError = undefined;
          if (observed.status === "stopped") return publicStatus(id, profile, observed);
        } catch (error) {
          if (!requested || !["PROFILE_CONFLICT", "PROFILE_INSPECTION_FAILED"].includes(error?.code)) throw error;
          observationError = error;
          await sleep(250);
          continue;
        }
        if (observed.proc && !sameProcess(observed.proc, proc)) fail("PROFILE_CONFLICT", "Chrome identity changed during stop.");
        if (!requested && i >= 3) break;
        await sleep(250);
      }
      if (observationError) throw observationError;
      fail("PROFILE_STOP_UNCONFIRMED", "Chrome did not quit normally. Close the exact managed Chrome window and check status.");
  }
  async remove(id, confirmed) {
    validateProfileId(id);
    if (confirmed !== true) fail("PROFILE_CONFIRM_REQUIRED", "Removing a profile permanently deletes its Chrome data. Use --confirm.");
    return this.#locked(id, async (_root, profile) => {
      if (!profile) return publicStatus(id, null, { status: "absent" });
      if (profile.state.leases.length || (await observe(profile)).status !== "stopped") {
        fail("PROFILE_BUSY", "Stop Chrome and close all sessions before removing the profile.");
      }
      fs.rmSync(profile.folder, { recursive: true });
      return { id, status: "removed", activeSessions: 0 };
    });
  }
}
