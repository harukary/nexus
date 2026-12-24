import fs from "node:fs";
import path from "node:path";
import { isMap, parseDocument } from "yaml";
import type { BackendKind } from "../backends/contract.js";
import type { SkillMode } from "../config/product-config.js";

export function skillInvocationMetadataPath(backend: BackendKind): string {
  return backend === "codex" ? "agents/openai.yaml" : "SKILL.md";
}

/** The same transformation is used by publication and read-only verification. */
export function projectSkillInvocationMetadata(backend: BackendKind, mode: Exclude<SkillMode, "disabled">, original: string | null): string | null {
  const manual = mode === "manual";
  if (backend === "codex") {
    if (!manual && original === null) return null;
    const document = parseDocument(original || "{}");
    if (document.errors.length || !isMap(document.contents)) throw new Error("Invalid Skill metadata");
    const key = ["policy", "allow_implicit_invocation"];
    if (manual) {
      if (document.getIn(key) === false) return original;
      document.setIn(key, false);
    } else {
      if (!document.hasIn(key)) return original;
      document.deleteIn(key);
      const policy = document.get("policy", true);
      if (isMap(policy) && policy.items.length === 0) document.delete("policy");
    }
    return document.toString({ lineWidth: 0 });
  }

  if (original === null) throw new Error("Missing SKILL.md");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(original);
  if (!match) throw new Error("Missing Skill frontmatter");
  const document = parseDocument(match[1] ?? "");
  if (document.errors.length || !isMap(document.contents)) throw new Error("Invalid Skill frontmatter");
  const key = "disable-model-invocation";
  let changed = false;
  if (manual && document.get(key) !== true) {
    document.set(key, true);
    changed = true;
  } else if (!manual && document.has(key)) {
    document.delete(key);
    changed = true;
  }
  // OpenCode's vendor-specific metadata takes precedence over the portable field.
  const opencodeKey = ["metadata", "opencode/autoinvoke"];
  if (backend === "opencode" && document.hasIn(opencodeKey)) {
    document.deleteIn(opencodeKey);
    const metadata = document.get("metadata", true);
    if (isMap(metadata) && metadata.items.length === 0) document.delete("metadata");
    changed = true;
  }
  return changed ? `---\n${document.toString({ lineWidth: 0 })}---\n${original.slice(match[0].length)}` : original;
}

/** Project the configured invocation policy only into generated backend files. */
export function applySkillInvocationMode(directory: string, backend: BackendKind, mode: Exclude<SkillMode, "disabled">): void {
  const file = path.join(directory, skillInvocationMetadataPath(backend));
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const projected = projectSkillInvocationMetadata(backend, mode, original);
  if (projected !== null && projected !== original) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, projected, "utf8");
  }
}
