import type { MessageKey } from "../i18n/messages";

const PROJECT_ERROR_MESSAGES: Record<string, MessageKey> = {
  project_path_not_absolute: "projectErrorNotAbsolute",
  project_path_not_allowed: "projectErrorNotAllowed",
  project_path_not_directory: "projectErrorNotDirectory",
  project_path_in_use: "projectErrorInUse",
  project_has_conversations: "projectErrorHasConversations",
  project_not_found: "projectErrorNotFound"
};

/** Maps a server error code to a user-facing message; unknown codes return null. */
export function projectErrorMessageKey(code: string | undefined): MessageKey | null {
  return (code && PROJECT_ERROR_MESSAGES[code]) || null;
}
