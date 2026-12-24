import { realpath, readFile, stat } from "node:fs/promises";
import { join, sep, extname } from "node:path";
import type { FileSource } from "@nexus/client/types";
import type { NexusApiClient } from "@nexus/client/client";

/** Types whose default application only displays them; nothing here runs code. */
const OPENABLE = new Set([".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".mp4", ".mov", ".m4a", ".mp3", ".wav", ".txt", ".md", ".csv", ".docx", ".xlsx", ".pptx", ".key", ".pages", ".numbers"]);
const LIMIT = 25 * 1024 * 1024;

const loopback = (origin: string) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname);

async function baseDirectory(client: NexusApiClient, source: FileSource, threadId: string | null) {
  if (source.kind === "project") {
    // Hosts publish the folder of the primary checkout only.
    const project = (await client.listProjects()).projects.find(item => item.id === source.projectId);
    return project?.roots.some(root => root.rootId === source.rootId && root.isPrimary) ? project.path : null;
  }
  return source.kind === "thread" && threadId ? (await client.getSnapshot(threadId)).workTarget?.workingDirectory ?? null : null;
}

/**
 * The path of a host file on this Mac, or null. A loopback origin may still be a
 * tunnel to another machine, so the local file must also match the host's copy.
 */
export async function localFile(client: NexusApiClient, origin: string, source: FileSource, threadId: string | null, path: string) {
  if (!loopback(origin)) return null;
  const base = await baseDirectory(client, source, threadId);
  if (!base?.startsWith(sep)) return null;
  try {
    const root = await realpath(base), real = await realpath(join(root, path));
    if (!real.startsWith(root + sep)) return null;
    const info = await stat(real);
    if (!info.isFile()) return null;
    if (info.size <= LIMIT) {
      const served = await client.fetchAuthenticatedBinary(client.getFileDownloadUrl(source, path), { maxBytes: LIMIT });
      if (!Buffer.from(served.bytes).equals(await readFile(real))) return null;
    } else if ((await client.readFileContent(source, path, { startLine: 1, endLine: 1 })).sizeBytes !== info.size) return null;
    return { path: real, openable: OPENABLE.has(extname(real).toLowerCase()) };
  } catch { return null; }
}
