/** Strict recognition of Skill loads. Only the Skill name and reference path are retained. */
export interface SkillAccess {
  name: string;
  /** Present for a `references/` read; absent when the Skill itself was loaded. */
  reference?: string;
}

// Only paths under a loaded or published `skills/` directory. Reading `global/skills` source is editing, not use.
const SKILL_PATH = /((?:~|\.{1,2})?\/?[^\s'"`;|&()<>]*?)(?<![\w.-])skills\/(?:\.system\/)?([\w.-]{1,128})\/(SKILL\.md|references\/[\w.\/-]*[\w-])/g;
const READ_TOOL = /^(?:read|read_file|view_file)$/i;
const SHELL_TOOL = /^(?:bash|shell|terminal|run_command|execute_command|exec_command)$/i;
const READ_COMMAND = /^\s*(?:(?:\/usr)?\/bin\/)?(?:cat|head|tail|nl|sed\s+-n)\s/;

function fromPaths(text: string): SkillAccess[] {
  const found: SkillAccess[] = [];
  for (const match of text.matchAll(SKILL_PATH)) {
    const prefix = match[1] ?? "";
    if (!prefix || /(?:^|\/)global\/$/.test(prefix)) continue;
    found.push({ name: match[2]!, ...(match[3] === "SKILL.md" ? {} : { reference: match[3]! }) });
  }
  return found;
}

/** `cat`-style segments only, so searches and audits that merely mention a Skill are not counted. */
function fromCommand(command: string): SkillAccess[] {
  const script = /^\S*(?:zsh|bash|sh)\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(command)?.[2] ?? command;
  return script.split(/&&|\|\||[;|\n]/).filter(part => READ_COMMAND.test(part)).flatMap(fromPaths);
}

function unique(items: SkillAccess[]): SkillAccess[] {
  return [...new Map(items.map(item => [item.name + "\0" + (item.reference ?? ""), item])).values()].slice(0, 16);
}

/** `args` is a tool's native input; `target` is an already retained preview target. */
export function skillAccesses(toolName: string | undefined, args: unknown, target?: string): SkillAccess[] {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const values = Object.entries(input).map(([key, value]) => [key.toLowerCase().replaceAll("_", ""), value] as const);
  const pick = (...keys: string[]) => values.filter(([key, value]) => keys.includes(key) && typeof value === "string").map(([, value]) => value as string);
  if (toolName && /^skill$/i.test(toolName)) {
    const name = pick("skill", "name")[0] ?? target;
    return name && /^[\w.:-]{1,128}$/.test(name) ? [{ name }] : [];
  }
  if (toolName && READ_TOOL.test(toolName)) {
    return unique([...pick("filepath", "absolutepath", "path", "targetfile"), target ?? ""].flatMap(fromPaths));
  }
  if (toolName && SHELL_TOOL.test(toolName)) {
    return unique([...pick("command", "commandline"), target ?? ""].flatMap(fromCommand));
  }
  return [];
}
