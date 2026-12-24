export const NEXUS_GOAL_OBJECTIVE_MAX_LENGTH = 1_500;

export const buildGoalObjectiveTooLongMessage = (actualLength: number): string =>
  [
    `The goal was not created because the objective is too long (${actualLength.toLocaleString("en-US")} / ${NEXUS_GOAL_OBJECTIVE_MAX_LENGTH.toLocaleString("en-US")} characters).`,
    "Save the detailed specification to a Markdown file in the current workspace, and give the goal only its absolute path, the purpose, and the completion criteria.",
    "Example: Treat /absolute/path/to/goal.md as the source of truth, implement and verify every requirement in it, and meet its completion criteria."
  ].join("\n\n");

export const truncateVisibleText = (value: string, maxLength: number, label: string): string => {
  if (value.length <= maxLength) {
    return value;
  }
  const marker = `\n...[${label} truncated. See the source file in the workspace for details]`;
  return `${value.slice(0, Math.max(0, maxLength - marker.length))}${marker}`;
};
