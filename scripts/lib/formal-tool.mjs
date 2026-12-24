import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const member = "extension/tools/tla2tools.jar";

// tool.url records where the reviewed build came from, but upstream replaces
// that release in place. Obtain those exact bytes from a pinned TLA+ VSIX.
export async function resolveTlcJar({ tool, toolArchive }, cache, supplied) {
  const jar = supplied ? path.resolve(supplied) : path.join(cache, "tla2tools-v" + tool.version + ".jar");
  if (!existsSync(jar)) {
    if (supplied) throw new Error("TLA2TOOLS_JAR does not exist");
    const response = await fetch(toolArchive.url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("TLC archive download failed: HTTP " + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== toolArchive.sha256) throw new Error("TLC archive checksum mismatch");

    mkdirSync(cache, { recursive: true });
    const scratch = mkdtempSync(path.join(cache, "download-"));
    try {
      writeFileSync(path.join(scratch, "tools.vsix"), bytes);
      execFileSync("jar", ["xf", "tools.vsix", member], { cwd: scratch, timeout: 15_000 });
      const extracted = path.join(scratch, member);
      if (hash(readFileSync(extracted)) !== tool.sha256) throw new Error("Downloaded TLC checksum mismatch");
      renameSync(extracted, jar);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (hash(readFileSync(jar)) !== tool.sha256) throw new Error("TLC checksum mismatch: " + jar);
  return jar;
}
