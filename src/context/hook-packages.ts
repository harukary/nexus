import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { BACKEND_KINDS } from "../backends/contract.js";
import { assertSyncPathWithinRoot } from "./sync-tree.js";
import { isSensitiveRelativePath } from "../projects/workspace-reader.js";

const packageName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const resourceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const maxFiles = 128;
const maxBytes = 2 * 1024 * 1024;
const maxPackages = 128;

export const hookBackendSchema = z.enum(BACKEND_KINDS);
export const hookDefinitionSchema = z.object({
  name: packageName,
  description: z.string().trim().min(1).max(500),
  event: z.enum(["PreToolUse", "PostToolUse"]),
  // An approved package script, not a shell command string or interpreter options.
  command: z.enum(["node", "sh", "bash"]),
  args: z.array(z.string().max(4096).refine(value => !value.includes("\0"))).min(1).max(32),
  backends: z.array(hookBackendSchema).min(1).max(BACKEND_KINDS.length)
    .refine(values => new Set(values).size === values.length),
  timeoutSeconds: z.number().int().min(1).max(30),
}).strict();

export type HookBackend = z.infer<typeof hookBackendSchema>;
export type HookDefinition = z.infer<typeof hookDefinitionSchema>;
export type HookScope =
  | { origin: "common" | "user"; root: string }
  | { origin: "project"; root: string; projectId: string; rootId: string };

export type HookPackageSummary = {
  id: string;
  origin: HookScope["origin"];
  name: string;
  definition: HookDefinition | null;
  digest: string | null;
  problem: "invalid_name" | "invalid_package" | null;
};

export type HookPackage = {
  summary: HookPackageSummary & { definition: HookDefinition; digest: string; problem: null };
  scope: HookScope;
  files: Map<string, Buffer>;
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hookPackageId(scope: HookScope, name: string): string {
  // The release directory is not the identity of Common Context.
  // A checkout recreated at the same path is a different executable owner.
  // Use the directory identity, not its mutable Git HEAD or mtime.
  const stat=scope.origin==="project"?fs.lstatSync(scope.root):undefined;
  if(stat&&!stat.isDirectory())throw new Error("Invalid Hook checkout");
  const owner = scope.origin === "project"
    ? [scope.origin, scope.projectId, scope.rootId, path.resolve(scope.root),stat!.dev,stat!.ino,stat!.birthtimeMs]
    : [scope.origin];
  return "hook_" + hash(JSON.stringify([...owner, name]));
}

function assertResource(relative: string): void {
  if (!relative.split("/").every(segment => resourceName.test(segment)) ||
      isSensitiveRelativePath(relative)) {
    throw new Error("Invalid hook resource path");
  }
}

function readBoundedFile(file: string, budget: number): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > budget)
      throw new Error("Invalid hook resource");
    // Read a bounded number of bytes even if a concurrent writer grows the file.
    const data = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < data.length) {
      const count = fs.readSync(fd, data, read, data.length - read, null);
      if (!count) break;
      read += count;
    }
    const after = fs.fstatSync(fd);
    if (read !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs)
      throw new Error("Hook resource changed during read");
    return data.subarray(0, read);
  } finally { fs.closeSync(fd); }
}

function packageDirectory(scope: HookScope, name: string): string {
  return path.join(scope.root, ...(scope.origin === "project" ? [".agents", "hooks", name] : ["hooks", name]));
}

export function readHookPackage(scope: HookScope, name: string): HookPackage {
  packageName.parse(name);
  const directory = packageDirectory(scope, name);
  assertSyncPathWithinRoot(scope.root, directory);
  if (!fs.lstatSync(directory).isDirectory()) throw new Error("Invalid hook package directory");
  const files = new Map<string, Buffer>();
  let total = 0;
  let entries = 0;
  function visit(relative: string): void {
    const dir = path.join(directory, relative);
    assertSyncPathWithinRoot(directory, dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      if (++entries > maxFiles) throw new Error("Hook package has too many resources");
      const child = relative ? relative + "/" + entry.name : entry.name;
      assertResource(child);
      const absolute = path.join(directory, child);
      assertSyncPathWithinRoot(directory, absolute);
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) {
        const bytes = readBoundedFile(absolute, maxBytes - total);
        total += bytes.length;
        files.set(child, bytes);
      } else throw new Error("Hook links and special files are unsupported");
    }
  }
  visit("");
  const definition=validateHookFiles(name,files);
  const digest=digestHookFiles(files);
  return {
    scope,files,
    summary:{id:hookPackageId(scope,name),origin:scope.origin,name,definition,digest,problem:null}
  };
}

/** Validate proposed bytes before editing canonical source. Never execute them. */
export function validateHookFiles(name:string,files:Map<string,Buffer>):HookDefinition {
  packageName.parse(name);
  if(files.size>maxFiles||[...files.values()].reduce((total,bytes)=>total+bytes.length,0)>maxBytes)
    throw new Error("Hook package exceeds resource limit");
  for(const relative of files.keys())assertResource(relative);
  const manifest = files.get("hook.json");
  if (!manifest || manifest.length > 64 * 1024) throw new Error("Missing or oversized hook.json");
  const raw = manifest.toString("utf8");
  if (!Buffer.from(raw).equals(manifest)) throw new Error("Invalid UTF-8 hook.json");
  const definition = hookDefinitionSchema.parse(JSON.parse(raw));
  if (definition.name !== name) throw new Error("Hook package name does not match directory");
  const script = definition.args[0]!;
  if (!script.startsWith("./") || !files.has(script.slice(2)) || script === "./hook.json")
    throw new Error("Hook executable must be a package-local script");
  assertResource(script.slice(2));
  return definition;
}

export function digestHookFiles(files: Map<string, Buffer>): string {
  // The digest includes exact bytes and relative names of every resource.
  return hash(JSON.stringify([...files.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")])));
}

export function listHookPackages(scope: HookScope): HookPackageSummary[] {
  const container = path.dirname(packageDirectory(scope, "placeholder"));
  if (!fs.existsSync(scope.root)) return [];
  assertSyncPathWithinRoot(scope.root, container);
  const stat = fs.lstatSync(container, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("Hook container is not a directory");
  const entries = fs.readdirSync(container, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  if (entries.length > maxPackages) throw new Error("Too many hook packages");
  return entries.map(entry => {
    const name = entry.name;
    const invalid = (problem: NonNullable<HookPackageSummary["problem"]>): HookPackageSummary =>
      ({ id: hookPackageId(scope, name), origin: scope.origin, name, definition: null, digest: null, problem });
    if (!packageName.safeParse(name).success) return invalid("invalid_name");
    try { return readHookPackage(scope, name).summary; }
    catch { return invalid("invalid_package"); }
  });
}

export const hookPackageIdSchema = z.string().regex(/^hook_[a-f0-9]{64}$/);
export const hookDigestSchema = z.string().regex(digestPattern);
