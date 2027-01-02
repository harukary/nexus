import fs from "node:fs";
import path from "node:path";
import type { BackendKind } from "../backends/contract.js";
import type { SkillUsageRow } from "../storage/usage-skill-repository.js";

export type SkillAnalyticsScope = "common" | "user" | "repository" | "unlisted";
export type SkillAnalyticsFlag = "zero_use" | "rare_use" | "heavy_frontmatter" | "monolithic" | "unused_references";
type SkillMode = "auto" | "manual" | "disabled";

export interface SkillCatalogEntry {
  name: string;
  packageId: string;
  scope: "common" | "user";
  mode: SkillMode;
  mutable: boolean;
  directory: string;
}
export interface SkillCatalog { revision: string | null; entries: SkillCatalogEntry[] }

const HEAVY_FRONTMATTER_BYTES = 800;
const MONOLITHIC_BYTES = 16 * 1024;
const HEAVY_REFERENCE_BYTES = 8 * 1024;
const RARE_USES = 2;

function measure(directory: string) {
  let content: string | null = null;
  try { content = fs.readFileSync(path.join(directory, "SKILL.md"), "utf8"); } catch { /* Reported as unknown. */ }
  let refCount = 0;
  let refBytes = 0;
  try {
    for (const entry of fs.readdirSync(path.join(directory, "references"), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      refCount += 1;
      refBytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
    }
  } catch { /* No references. */ }
  if (content === null) return { frontmatterBytes: null, bodyBytes: null, totalBytes: null, lines: null, refCount, refBytes };
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0] ?? "";
  const totalBytes = Buffer.byteLength(content);
  const frontmatterBytes = Buffer.byteLength(frontmatter);
  return { frontmatterBytes, bodyBytes: totalBytes - frontmatterBytes, totalBytes, lines: content.split("\n").length, refCount, refBytes };
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row); else groups.set(key(row), [row]);
  }
  return groups;
}

export function buildSkillUsageAnalytics(input: {
  catalog: SkillCatalog;
  loadRepositorySkillNames: () => ReadonlySet<string>;
  reads: SkillUsageRow[];
  explicit: SkillUsageRow[];
  filter: { scope?: SkillAnalyticsScope; mode?: SkillMode; unusedOnly?: boolean };
}) {
  const reads = groupBy(input.reads, row => row.name);
  const explicit = groupBy(input.explicit, row => row.name);
  const catalogNames = new Set(input.catalog.entries.map(entry => entry.name));
  // Only observed, unmanaged names need a filesystem lookup. They have no managed mode.
  const { scope, mode, unusedOnly } = input.filter;
  const external = mode || unusedOnly || scope === "common" || scope === "user" ? []
    : [...new Set([...reads.keys(), ...explicit.keys()])].filter(name => !catalogNames.has(name));
  const repositoryNames = external.length ? input.loadRepositorySkillNames() : null;

  const describe = (name: string, entry: SkillCatalogEntry | null) => {
    const itemScope: SkillAnalyticsScope = entry?.scope ?? (repositoryNames?.has(name) ? "repository" : "unlisted");
    const own = reads.get(name) ?? [];
    const invoked = explicit.get(name) ?? [];
    const loads = own.filter(row => !row.reference);
    const references = own.filter(row => row.reference);
    const all = [...own, ...invoked];
    const size = entry ? measure(entry.directory)
      : { frontmatterBytes: null, bodyBytes: null, totalBytes: null, lines: null, refCount: 0, refBytes: 0 };
    const uses = loads.length + invoked.length + references.length;
    const flags: SkillAnalyticsFlag[] = [];
    if (entry) {
      if (uses === 0) flags.push("zero_use");
      else if (uses <= RARE_USES) flags.push("rare_use");
      if ((size.frontmatterBytes ?? 0) > HEAVY_FRONTMATTER_BYTES) flags.push("heavy_frontmatter");
      if ((size.bodyBytes ?? 0) > MONOLITHIC_BYTES && size.refCount === 0) flags.push("monolithic");
      if (uses > 0 && references.length === 0 && size.refBytes >= HEAVY_REFERENCE_BYTES) flags.push("unused_references");
    }
    const topReferences = [...groupBy(references, row => row.reference)]
      .map(([reference, rows]) => ({ path: reference, readCount: rows.length, lastReadAt: rows.map(r => r.usedAt).sort().at(-1) ?? null }))
      .sort((a, b) => b.readCount - a.readCount).slice(0, 5);
    return {
      name,
      packageId: entry?.packageId ?? null,
      scope: itemScope,
      mode: entry?.mode ?? null,
      mutable: entry?.mutable ?? false,
      readCount: loads.length,
      explicitCount: invoked.length,
      conversationCount: new Set(all.map(row => row.conversationId)).size,
      referenceReadCount: references.length,
      lastUsedAt: all.map(row => row.usedAt).sort().at(-1) ?? null,
      backends: [...new Set(all.map(row => row.backend).filter((b): b is BackendKind => b !== null))].sort(),
      ...size,
      topReferences,
      flags
    };
  };

  const listed = input.catalog.entries.map(entry => describe(entry.name, entry));
  const items = [...listed, ...external.map(name => describe(name, null))];
  const auto = listed.filter(item => item.mode === "auto");
  const bytes = (list: typeof listed) => list.reduce((sum, item) => sum + (item.frontmatterBytes ?? 0), 0);
  const zero = auto.filter(item => item.flags.includes("zero_use"));
  const rare = auto.filter(item => item.flags.includes("rare_use"));
  const catalogTax = {
    totalSkills: listed.length,
    autoSkillCount: auto.length,
    manualSkillCount: listed.filter(item => item.mode === "manual").length,
    disabledSkillCount: listed.filter(item => item.mode === "disabled").length,
    totalAutoFrontmatterBytes: bytes(auto),
    activeAutoCount: auto.length - zero.length - rare.length,
    activeAutoFrontmatterBytes: bytes(auto) - bytes(zero) - bytes(rare),
    rareAutoCount: rare.length,
    rareAutoFrontmatterBytes: bytes(rare),
    zeroUseAutoCount: zero.length,
    zeroUseAutoFrontmatterBytes: bytes(zero),
    monolithicSkillCount: listed.filter(item => item.flags.includes("monolithic")).length,
    heavyFrontmatterCount: listed.filter(item => item.flags.includes("heavy_frontmatter")).length
  };
  const insights: Array<{ code: "unused_auto_skills" | "heavy_frontmatter" | "monolithic_skill" | "unused_heavy_references"; severity: "info" | "warn"; title: string; detail: string; skillName?: string }> = [];
  if (zero.length) {
    insights.push({ code: "unused_auto_skills", severity: "warn", title: `${zero.length} auto Skills have no observed use`,
      detail: `${zero.map(item => item.name).join(", ")}. Observation can be incomplete for older history; confirm before switching to manual.` });
  }
  for (const item of listed) {
    if (item.mode === "disabled") continue;
    const add = (code: (typeof insights)[number]["code"], title: string, detail: string) =>
      insights.push({ code, severity: "info", title, detail, skillName: item.name });
    if (item.mode === "auto" && item.flags.includes("heavy_frontmatter")) add("heavy_frontmatter", `${item.name}: long description`, `${item.frontmatterBytes} bytes of frontmatter are listed in every session.`);
    if (item.flags.includes("monolithic")) add("monolithic_skill", `${item.name}: large SKILL.md without references`, `${item.bodyBytes} bytes load at once.`);
    if (item.flags.includes("unused_references")) add("unused_heavy_references", `${item.name}: references not read`, `${item.refBytes} bytes of references had no observed read.`);
  }

  const filtered = items.filter(item =>
    (!input.filter.scope || item.scope === input.filter.scope) &&
    (!input.filter.mode || item.mode === input.filter.mode) &&
    (!input.filter.unusedOnly || item.readCount + item.explicitCount + item.referenceReadCount === 0))
    .sort((a, b) => (b.readCount + b.explicitCount) - (a.readCount + a.explicitCount) || (b.frontmatterBytes ?? 0) - (a.frontmatterBytes ?? 0) || a.name.localeCompare(b.name));

  return { catalogRevision: input.catalog.revision, catalogTax, items: filtered, insights };
}
