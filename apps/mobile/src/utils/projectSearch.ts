import type { NavigationConversation } from "@nexus/client/types";

/** Keep the current input distinct from the last term eligible for remote search. */
export function projectSearch(input: string, debounced: string) {
  const term = input.trim();
  const needle = term.toLocaleLowerCase();
  const matches = (value: string | null | undefined) =>
    value != null && value.toLocaleLowerCase().includes(needle);
  return {
    term,
    pending: term !== "" && term !== debounced,
    matches,
    // The activity index is independent of history pages and cannot take a query.
    matchesActivity(host: string, row: NavigationConversation) {
      return !term || matches(host) || matches(row.project?.name) || matches(row.title) ||
        matches(row.conversationId) || matches(row.firstUserMessagePreview) || matches(row.lastMessagePreview);
    }
  };
}
