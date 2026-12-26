/** OpenCode permission rules: `*` and `?` wildcards, and the last matching rule wins. */
export type OpencodePermissionRule = { action: string; resource: string; effect: string };

export function matchesPermissionPattern(pattern: string, value: string): boolean {
  let p = 0, v = 0, star = -1, checkpoint = 0;
  while (v < value.length) {
    if (pattern[p] === "*") { star = p++; checkpoint = v; }
    else if (pattern[p] === "?" || pattern[p] === value[v]) { p++; v++; }
    else if (star >= 0) { p = star + 1; v = ++checkpoint; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** The last rule covering every resource of an action, or -1. */
export function broadPermissionIndex(rules: readonly OpencodePermissionRule[], action: string): number {
  for (let i = rules.length - 1; i >= 0; i -= 1) {
    if (rules[i]!.resource === "*" && matchesPermissionPattern(rules[i]!.action, action)) return i;
  }
  return -1;
}

/** A Task can run any command and write anywhere, so its caller must already be able to. */
const TASK_EQUIVALENT_ACTIONS = ["shell", "edit", "external_directory"] as const;

/** Every Task-equivalent action is allowed for all resources, with no later exception. */
export function allowsUnrestrictedExecution(rules: readonly OpencodePermissionRule[]): boolean {
  return TASK_EQUIVALENT_ACTIONS.every(action => {
    const broad = broadPermissionIndex(rules, action);
    return broad >= 0 && rules[broad]!.effect === "allow" &&
      rules.slice(broad + 1).every(rule => rule.effect === "allow" || !matchesPermissionPattern(rule.action, action));
  });
}
