import { getNestedRecord, pickString } from "../core/payload.js";
import { skillAccesses, type SkillAccess } from "../core/skill-access.js";

/** User-facing preview only. Never retain complete native arguments or result objects. */
export interface ToolPreview {
  name?: string;
  title?: string;
  target?: string;
  result?: string;
  withheld?: true;
  /** Loaded Skill names survive redaction: protected home paths would otherwise hide every read. */
  skills?: SkillAccess[];
}

const WITHHELD = "Sensitive details omitted";
const MAX_TITLE = 160;
const MAX_TARGET = 600;
const MAX_RESULT = 2400;
const INPUT_KEYS = new Set(["command", "commandline", "filepath", "absolutepath", "targetfile", "path", "directory", "directorypath", "searchpath", "pattern", "query", "url", "id"]);
// Conservative suppression of common credential formats, protected paths, and secret-reading commands.
const SENSITIVE = [
  /\b[\w.-]*(?:api[_-]?key|token|password|passwd|credential|secret|authorization|cookie|private[_-]?key)[\w.-]*["']?\s*[:=]/i,
  /\b(?:bearer|basic)\s+\S+|\b(?:sk[-_][\w-]{8,}|gh[pousr]_[\w]{8,}|github_pat_[\w_]{8,}|AIza[\w-]{20,}|xox[baprs]-[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b|-----BEGIN [^-\n]*PRIVATE KEY-----/i,
  /(?:^|[\s/"'\\])(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.nexus|\.kube|\.docker|credentials(?:\.json)?|secrets|keychains)(?=$|[\s/"'\\:])|\.(?:pem|p8|p12|key|keystore|jks)(?=$|[\s"'\\:])/i,
  /\b(?:printenv|keychain|security\s+find|gh\s+auth\s+token|nexus\s+secrets|bw\s+get|op\s+read|git\s+credential)\b|(?:^|[;&|\n])\s*env(?:\s|$)|\$\{?[\w]*(?:TOKEN|PASSWORD|SECRET|API_KEY|PRIVATE_KEY)\b/i,
  /\s--(?:token|password|api-key|secret|header|user)(?:[=\s]|$)|\s-[Hu]\s|https?:\/\/[^\s/]+@|https?:\/\/[^\s]*[?][^\s]*/i,
];
function sensitive(value: string): boolean { return SENSITIVE.some(pattern => pattern.test(value)); }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown, limit: number, singleLine = false): string | undefined {
  if (typeof value !== "string") return;
  const bounded = value.slice(0, 16_384).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (!bounded) return;
  if (sensitive(bounded)) return WITHHELD;
  const clean = singleLine ? bounded.replace(/\s+/g, " ") : bounded.split("\n").slice(0, 30).join("\n");
  return clean.length > limit || value.length > 16_384 || (!singleLine && clean !== bounded)
    ? clean.slice(0, limit) + "…" : clean;
}

function name(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w.:-]{1,120}$/.test(value) && !sensitive(value) ? value : undefined;
}

/** Only explicitly selected input fields; no arbitrary argument serialization. */
function targets(value: unknown, locations: unknown): string | undefined {
  const input = record(value);
  const parts: string[] = [];
  if (input) {
    if (Object.keys(input).some(key => /(?:password|passwd|credential|secret|token|api.?key|authorization|cookie|private.?key)/i.test(key))) return WITHHELD;
    for (const [key, value] of Object.entries(input)) {
      if (!INPUT_KEYS.has(key.toLowerCase().replaceAll("_", ""))) continue;
      const part = text(value, MAX_TARGET, true);
      if (part) parts.push(part);
    }
  }
  if (Array.isArray(locations)) for (const item of locations.slice(0, 8)) {
    const location = record(item);
    const path = text(location?.path, MAX_TARGET, true);
    if (path) parts.push(path === WITHHELD ? path : path + (Number.isSafeInteger(location?.line) && Number(location?.line) > 0 ? ":" + location?.line : ""));
  }
  if (parts.includes(WITHHELD)) return WITHHELD;
  return text([...new Set(parts)].join("\n"), MAX_TARGET);
}

/** Explicitly typed text and diff content. Images, resources and arbitrary objects are not copied. */
function resultText(value: unknown): string | undefined {
  if (typeof value === "string") return text(value, MAX_RESULT);
  if (!Array.isArray(value)) return;
  const parts: string[] = [];
  for (const entry of value.slice(0, 8)) {
    const item = record(entry);
    if (!item) continue;
    const block = item.type === "content" ? getNestedRecord(item, "content") : item;
    if (block?.type === "text") {
      const part = text(block.text, MAX_RESULT);
      if (part) parts.push(part);
    } else if (item.type === "diff" || typeof item.diff === "string") {
      const path = text(item.path, MAX_TARGET, true);
      const diff = text(item.diff, MAX_RESULT);
      const before = text(item.oldText, MAX_RESULT);
      const after = text(item.newText, MAX_RESULT);
      if ([path, diff, before, after].includes(WITHHELD)) return WITHHELD;
      parts.push([path, diff ?? [before ? "Before:\n" + before : "", after ? "After:\n" + after : ""].filter(Boolean).join("\n")].filter(Boolean).join("\n"));
    }
  }
  if (parts.includes(WITHHELD)) return WITHHELD;
  return text(parts.join("\n"), MAX_RESULT);
}

/** Result previews are restricted to local execution/search/edit operations.
 * Read bodies, arbitrary MCP responses, agent prompts, and unknown result objects are not retained. */
const RESULT_TOOLS = /^(?:bash|shell|terminal|run_command|execute_command|exec_command|edit|write|apply_patch|replace|replace_file_content|multi_replace_file_content|grep|grep_search|glob|find_by_name|search|search_files|list_dir)$/i;
const TARGET_TOOLS = /^(?:read|read_file|view_file|list_directory|skill|delete|move|fetch|websearch|webfetch)$/i;
function isMcpTool(toolName: unknown): boolean {
  return typeof toolName === "string" && /^mcp(?:__|[:._-])/i.test(toolName);
}
export function allowsToolResult(kind: unknown, toolName: unknown): boolean {
  if (isMcpTool(toolName)) return false;
  if (kind === "execute" || kind === "edit" || kind === "search") return true;
  return typeof toolName === "string" && RESULT_TOOLS.test(toolName);
}
export function allowsToolTarget(kind: unknown, toolName: unknown): boolean {
  if (isMcpTool(toolName)) return false;
  return allowsToolResult(kind, toolName) || ["read","delete","move","fetch"].includes(String(kind)) ||
    typeof toolName === "string" && TARGET_TOOLS.test(toolName);
}

export function makeToolPreview(input: {
  name?: unknown; title?: unknown; args?: unknown; locations?: unknown; content?: unknown;
  allowResult?: boolean; prior?: ToolPreview | undefined; exitCode?: unknown;
}): ToolPreview {
  const prior = input.prior ?? {};
  const toolName = name(input.name) ?? prior.name;
  const loaded = skillAccesses(toolName, input.args);
  const skills = loaded.length ? loaded : prior.skills;
  const kept = skills ? {skills} : {};
  if (prior.withheld) return { ...(toolName ? {name:toolName} : {}), ...kept, withheld:true };
  const title = text(input.title, MAX_TITLE, true) ?? prior.title;
  const target = targets(input.args, input.locations) ?? prior.target;
  const output = input.allowResult ? resultText(input.content) : undefined;
  const result = output === WITHHELD ? WITHHELD : input.allowResult
    ? text([Number.isSafeInteger(input.exitCode) ? "Exit code: " + input.exitCode : undefined, output].filter(Boolean).join("\n"), MAX_RESULT) ?? prior.result
    : undefined;
  if ([title, target, result].includes(WITHHELD)) return { ...(toolName ? {name:toolName} : {}), ...kept, withheld:true };
  return { ...(toolName ? {name:toolName} : {}), ...(title ? {title} : {}), ...(target ? {target} : {}), ...(result ? {result} : {}), ...kept };
}

/** Revalidate retained diagnostic data at the replay boundary. */
export function readToolPreview(value: unknown): ToolPreview {
  const item = record(value);
  if (!item) return {};
  const toolName = name(item.name);
  const title = text(item.title, MAX_TITLE, true);
  const target = text(item.target, MAX_TARGET);
  const result = text(item.result, MAX_RESULT);
  const skills = Array.isArray(item.skills) ? item.skills.slice(0, 16).flatMap(value => {
    const skill = record(value);
    const skillName = name(skill?.name);
    const reference = typeof skill?.reference === "string" && /^references\/[\w./-]{1,200}$/.test(skill.reference) ? skill.reference : undefined;
    return skillName ? [{name:skillName, ...(reference ? {reference} : {})}] : [];
  }) : [];
  const kept = skills.length ? {skills} : {};
  if (item.withheld === true || [title, target, result].includes(WITHHELD)) return { ...(toolName ? {name:toolName} : {}), ...kept, withheld:true };
  return { ...(toolName ? {name:toolName} : {}), ...(title ? {title} : {}), ...(target ? {target} : {}), ...(result ? {result} : {}), ...kept };
}

export function formatWorkPreview(fallback: string, status: string, preview: ToolPreview): string {
  const title = preview.title ?? preview.name ?? fallback;
  return [title + " · " + status,
    preview.target !== title ? preview.target : undefined,
    preview.name && preview.name !== title ? "Tool: " + preview.name : undefined,
    preview.withheld ? WITHHELD : undefined,
    preview.result ? "Result:\n" + preview.result : undefined
  ].filter(Boolean).join("\n");
}

export function codexToolPreview(item: Record<string, unknown> | null, prior?: ToolPreview): ToolPreview {
  if (!item) return {};
  // The retained diagnostic representation contains only this preview, not native args/results.
  if (item.preview !== undefined) return readToolPreview(item.preview);
  switch (item.type) {
    case "commandExecution":
      return makeToolPreview({args:{command:item.command}, content:item.aggregatedOutput, exitCode:item.exitCode, allowResult:true, prior});
    case "fileChange":
      return makeToolPreview({locations:item.changes, content:item.changes, allowResult:true, prior});
    case "mcpToolCall":
      return makeToolPreview({name:[pickString(item, ["server"]), pickString(item, ["tool"])].filter(Boolean).join(":"), prior});
    case "dynamicToolCall":
      return makeToolPreview({name:item.tool, prior});
    case "webSearch":
      return makeToolPreview({args:{query:item.query}, prior});
    case "collabAgentToolCall":
      return makeToolPreview({name:item.tool, prior});
    default: return {};
  }
}
