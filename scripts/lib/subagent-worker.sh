#!/usr/bin/env bash
# Shared native worker argument builder. The managed task entrypoint below receives
# server-validated settings and never sources the gateway's dotenv or credentials.
opencode_worker_launcher() {
  cat <<'PY'
import json
import os
import sys

profile, command, *args = sys.argv[1:]
if profile not in {"read-only", "workspace-write", "danger-full-access"}:
    raise SystemExit(f"unsupported OpenCode sandbox profile: {profile}")
config = json.loads(os.environ.get("OPENCODE_CONFIG_CONTENT") or "{}")
rules = [{"action": "*", "resource": "*", "effect": "allow" if profile == "danger-full-access" else "deny"}]
if profile != "danger-full-access":
    actions = ["read", "glob", "grep"] + (["edit"] if profile == "workspace-write" else [])
    rules.extend({"action": action, "resource": "*", "effect": "allow"} for action in actions)
config["permissions"] = rules
env = {**os.environ, "OPENCODE_CONFIG_CONTENT": json.dumps(config, separators=(",", ":"))}
os.execvpe(command, [command, *args], env)
PY
}

build_subagent_worker_command() {
  local launcher_backend="$1" executable="$2" cwd="$3" cli_model="$4"
  local reasoning_effort="$5" sandbox="$6" prompt="$7"
  worker_requires_cwd="false"
  case "${launcher_backend}" in
    codex)
      local codex_command="$executable"
      worker_cmd=("env" "CODEX_HOME=${CODEX_HOME}" "${codex_command}" "exec" "-C" "${cwd}" "-m" "${cli_model}" "--skip-git-repo-check")
      if [[ -n "${reasoning_effort}" ]]; then
        worker_cmd+=("-c" "model_reasoning_effort=\"${reasoning_effort}\"")
      fi
      if [[ "${sandbox}" == "danger-full-access" ]]; then
        worker_cmd+=("--dangerously-bypass-approvals-and-sandbox")
      else
        worker_cmd+=("-s" "${sandbox}")
      fi
      worker_cmd+=("${prompt}")
      ;;
    opencode)
      if [[ -n "${reasoning_effort}" ]]; then
        echo "subagent run --reasoning-effort is not supported by the OpenCode launcher" >&2
        return 2
      fi
      local opencode_command="$executable"
      local opencode_launcher=""
      opencode_launcher="$(opencode_worker_launcher)"
      worker_cmd=("python3" "-c" "${opencode_launcher}" "${sandbox}" "${opencode_command}" "run" "--standalone" "-m" "${cli_model}")
      worker_requires_cwd="true"
      if [[ "${sandbox}" == "danger-full-access" ]]; then
        worker_cmd+=("--auto")
      fi
      worker_cmd+=("${prompt}")
      ;;
    claude)
      local claude_command="$executable"
      local claude_config_dir="${CLAUDE_HOME:-${NEXUS_HOME}/.claude}"
      worker_cmd=("env" "CLAUDE_CONFIG_DIR=${claude_config_dir}" "${claude_command}" "-p" "--model" "${cli_model}" "--output-format" "json" "--no-session-persistence" "--no-chrome" "--strict-mcp-config")
      if [[ -n "${reasoning_effort}" ]]; then
        worker_cmd+=("--effort" "${reasoning_effort}")
      fi
      case "${sandbox}" in
        read-only)
          worker_cmd+=("--tools" "Read,Glob,Grep")
          ;;
        workspace-write)
          worker_cmd+=("--permission-mode" "acceptEdits" "--tools" "Read,Glob,Grep,Edit,Write,NotebookEdit")
          ;;
        danger-full-access)
          worker_cmd+=("--dangerously-skip-permissions")
          ;;
      esac
      worker_cmd+=("--" "${prompt}")
      worker_requires_cwd="true"
      ;;
    antigravity)
      local antigravity_command="$executable" antigravity_prompt=""
      case "${reasoning_effort}" in
        ""|low|medium|high|xhigh|max) ;;
        *) echo "subagent run --reasoning-effort for Antigravity must be one of low|medium|high|xhigh|max" >&2; return 2 ;;
      esac
      case "${sandbox}" in
        read-only) antigravity_prompt=$'Nexus worker contract: treat the current project as read-only. Inspect with native file/search tools; do not modify files.\n\nTask:\n'"${prompt}" ;;
        workspace-write) antigravity_prompt=$'Nexus worker contract: the current project is the only writable workspace. Prefer native file/search/edit tools. Shell commands requiring approval may be unavailable.\n\nTask:\n'"${prompt}" ;;
        danger-full-access) antigravity_prompt="${prompt}" ;;
      esac
      local antigravity_home="${NEXUS_HOME:-${HOME}/.nexus}"
      if [[ "${antigravity_home}" != /* ]]; then antigravity_home="${PWD}/${antigravity_home}"; fi
      worker_cmd=("${antigravity_command}" "--gemini_dir" "${antigravity_home%/}/.gemini" "--new-project" "-p" "${antigravity_prompt}" "--model" "${cli_model}" "--output-format" "json" "--print-timeout" "15m")
      if [[ -n "${reasoning_effort}" ]]; then
        worker_cmd+=("--effort" "${reasoning_effort}")
      fi
      case "${sandbox}" in
        read-only) worker_cmd+=("--mode" "plan" "--sandbox") ;;
        workspace-write) worker_cmd+=("--mode" "accept-edits" "--sandbox") ;;
        danger-full-access) worker_cmd+=("--mode" "accept-edits" "--dangerously-skip-permissions") ;;
      esac
      worker_requires_cwd="true"
      ;;
    *)
      echo "unsupported subagents launcher backend: ${launcher_backend}" >&2
      return 2
      ;;
  esac

}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  if [[ $# -ne 7 ]]; then
    echo "Invalid managed worker arguments" >&2
    exit 2
  fi
  backend="$1" executable="$2" cwd="$3" model="$4" effort="$5" sandbox="$6" prompt_file="$7"
  [[ "$sandbox" == "read-only" || "$sandbox" == "workspace-write" ]] || exit 2
  [[ "$executable" == /* && -x "$executable" && -d "$cwd" && -f "$prompt_file" ]] || exit 2
  # The role instructions are an execution snapshot, not permanent Task metadata.
  IFS= read -r -d '' prompt < "$prompt_file" || true
  rm -- "$prompt_file"
  declare -a worker_cmd
  worker_requires_cwd="false"
  build_subagent_worker_command "$backend" "$executable" "$cwd" "$model" "$effort" "$sandbox" "$prompt"
  cd "$cwd"
  exec "${worker_cmd[@]}"
fi
