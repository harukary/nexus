export const ARTIFACT_REF_SCHEME = "nexus-artifact:";

const ARTIFACT_ID_RE = /^art_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INLINE_ARTIFACT_IMAGE_RE = /^!\[([^\]]*)\]\((nexus-artifact:art_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)$/i;
const ANY_ARTIFACT_REF_RE = /!?\[[^\]]*\]\((nexus-artifact:art_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;

export function parseArtifactRefUri(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith(ARTIFACT_REF_SCHEME)) return null;
  const id = trimmed.slice(ARTIFACT_REF_SCHEME.length);
  return ARTIFACT_ID_RE.test(id) ? id : null;
}

export function matchStandaloneArtifactLine(line: string): { artifactId: string; alt: string } | null {
  const match = INLINE_ARTIFACT_IMAGE_RE.exec(line.trim());
  if (!match) return null;
  const artifactId = parseArtifactRefUri(match[2]);
  if (!artifactId) return null;
  return { artifactId, alt: match[1] ?? "" };
}

/** Extracts unique `nexus-artifact:art_<uuid>` IDs referenced outside fenced code blocks and inline code spans. */
export function extractArtifactRefIds(markdown: string, limit = 20): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const parts = line.split(/(`[^`]*`)/g);
    for (let i = 0; i < parts.length; i += 2) {
      const segment = parts[i] ?? "";
      ANY_ARTIFACT_REF_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = ANY_ARTIFACT_REF_RE.exec(segment)) !== null) {
        const artifactId = parseArtifactRefUri(match[1]);
        if (!artifactId || seen.has(artifactId)) continue;
        seen.add(artifactId);
        found.push(artifactId);
        if (found.length >= limit) return found;
      }
    }
  }
  return found;
}
