// Collects the notices that must travel inside the signed app: Nexus itself,
// Electron/Chromium and every production dependency bundled into the renderer.
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const desktop = resolve(import.meta.dirname, "..");
const repo = resolve(desktop, "../..");
const out = resolve(process.argv[2] ?? join(desktop, "out/licenses"));

// Dependencies resolve inside the apps workspace; never pick up a parent's node_modules.
const boundary = resolve(desktop, "..");
function locate(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dir === boundary || dirname(dir) === dir) return null;
  }
}

const found = new Map();
async function walk(dir, optionalNames = new Set()) {
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const optional = new Set([...Object.keys(manifest.optionalDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {}), ...optionalNames]);
  const names = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies });
  for (const name of names) {
    const target = locate(name, dir);
    if (!target) {
      if (optional.has(name)) continue;
      throw new Error(`Missing dependency ${name} of ${manifest.name}`);
    }
    if (found.has(target)) continue;
    const child = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
    found.set(target, child);
    await walk(target);
  }
}
await walk(desktop);

const sections = [];
for (const [dir, manifest] of [...found].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
  // Workspace packages are Nexus itself and are covered by LICENSE.
  if (manifest.name.startsWith("@nexus/")) continue;
  const files = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^(licen[cs]e|copying|notice)/i.test(entry.name))
    .map(entry => entry.name).sort();
  const texts = await Promise.all(files.map(file => readFile(join(dir, file), "utf8")));
  const author = typeof manifest.author === "string" ? manifest.author : manifest.author?.name;
  if (!texts.length && !manifest.license) throw new Error(`No license information for ${manifest.name}`);
  sections.push([
    `${manifest.name} ${manifest.version} (${manifest.license ?? "see below"})`,
    ...(author ? [`Author: ${author}`] : []),
    "",
    texts.length ? texts.join("\n\n").trim() : `The package ships no license file; its manifest declares ${manifest.license}.`,
  ].join("\n"));
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await writeFile(join(out, "THIRD_PARTY_LICENSES.txt"), sections.join("\n\n" + "-".repeat(72) + "\n\n") + "\n");
await copyFile(join(repo, "LICENSE"), join(out, "LICENSE"));
await copyFile(join(repo, "THIRD_PARTY_NOTICES.md"), join(out, "THIRD_PARTY_NOTICES.md"));
const electronPackage = locate("electron", desktop);
if (!electronPackage) throw new Error("Electron is not installed");
const electron = join(electronPackage, "dist");
await copyFile(join(electron, "LICENSE"), join(out, "LICENSE.electron"));
await copyFile(join(electron, "LICENSES.chromium.html"), join(out, "LICENSES.chromium.html"));
console.log(`Collected ${sections.length} dependency notices.`);
