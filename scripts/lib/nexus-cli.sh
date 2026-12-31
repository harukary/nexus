# Shared runtime selection and command execution for both CLI entry points.
# shellcheck disable=SC1091
source "${repo_dir}/scripts/lib/bitwarden-secrets.sh"
# shellcheck disable=SC1091
source "${repo_dir}/scripts/lib/launchd-common.sh"

# Ensure required CLI tools are resolvable in non-interactive contexts
# such as launchd/watchdog-driven executions.
caller_path="${PATH:-/usr/bin:/bin}"
export PATH="${caller_path}:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

NEXUS_HOME="${NEXUS_HOME:-${HOME}/.nexus}"
CODEX_HOME="${CODEX_HOME:-${NEXUS_HOME}/.codex}"
OPENCODE_HOME="${OPENCODE_HOME:-${NEXUS_HOME}/.config/opencode}"
NEXUS_WORKSPACE_DIR="${NEXUS_WORKSPACE_DIR:-${CODEX_WORKSPACE_PATH:-${NEXUS_HOME}/artifacts}}"
NEXUS_LOG_DIR="${NEXUS_HOME}/logs"
DEFAULT_GATEWAY_PORT=18889
LAUNCHD_LABEL="${LAUNCHD_LABEL:-com.nexus.gateway}"
LAUNCHD_SETUP="${repo_dir}/scripts/setup-launchd-service.sh"
LAUNCHD_PLIST_PATH="${HOME}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"
STARTUP_WAIT_SECONDS=15

source_env_file() {
  local env_file="$1"
  if [[ -f "$env_file" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
  fi
}

if [[ "${NEXUS_HOME}" == "${repo_dir}/.nexus" ]]; then
  # pnpm run setup keeps the development environment next to the repository.
  source_env_file "${repo_dir}/.env"
  resolved_home="$(cd -- "${NEXUS_HOME}" 2>/dev/null && pwd -P)" || resolved_home=""
  expected_home="$(cd -- "${repo_dir}/.nexus" 2>/dev/null && pwd -P)" || expected_home=""
  if [[ -z "${resolved_home}" || "${resolved_home}" != "${expected_home}" ]]; then
    echo "Repository environment targets another home; pass NEXUS_HOME explicitly to select it." >&2
    exit 2
  fi
  NEXUS_HOME="${repo_dir}/.nexus"
fi
selected_runtime_home="${NEXUS_HOME}"
# Credential-aware execution must retain the caller cwd and never source a
# secret-bearing file into the shell.
if [[ "$cli_name" == nexus && "${1:-}" == secrets ]]; then
  shift
  exec env NEXUS_HOME="$selected_runtime_home" node "${repo_dir}/scripts/cli/secrets.mjs" "$@"
fi
source_env_file "${selected_runtime_home}/.env"
# Runtime env files may contain legacy NEXUS_HOME values. The caller-selected
# installation root owns the process; loading secrets must never switch homes.
NEXUS_HOME="${selected_runtime_home}"

strip_env_value() {
  local value="${1:-}"
  value="${value%\"}"
  value="${value#\"}"
  value="${value%\'}"
  value="${value#\'}"
  printf '%s\n' "$value"
}

read_env_value_from_runtime_files() {
  local key="$1"
  local env_files=("${NEXUS_HOME}/.env")
  local env_file
  for env_file in "${env_files[@]}"; do
    if [[ ! -f "$env_file" ]]; then
      continue
    fi
    local parsed
    parsed="$(awk -F= -v key="$key" '$1 ~ "^[[:space:]]*" key "[[:space:]]*$" {sub(/^[[:space:]]*/, "", $2); sub(/[[:space:]]*$/, "", $2); print $2; exit}' "$env_file")"
    parsed="$(strip_env_value "$parsed")"
    if [[ -n "$parsed" ]]; then
      printf '%s\n' "$parsed"
      return 0
    fi
  done
  return 1
}

resolve_gateway_port() {
  local configured_port=""
  if [[ -f "${NEXUS_HOME}/config.jsonc" ]]; then
    if [[ -f "${repo_dir}/runtime-package.json" ]]; then
      # A package reads config using its own compiled helper, never checkout TSX.
      configured_port="$(run_repo_cmd env NEXUS_HOME="${NEXUS_HOME}" node dist/scripts/config-cli.js get server.port 2>/dev/null || true)"
    elif [[ -f "${repo_dir}/scripts/config-cli.ts" ]]; then
      configured_port="$(run_repo_cmd pnpm exec tsx scripts/config-cli.ts get server.port 2>/dev/null || true)"
    fi
    if [[ "$configured_port" =~ ^[0-9]+$ ]] && [[ "$configured_port" -ge 1 ]] && [[ "$configured_port" -le 65535 ]]; then
      printf '%s\n' "$configured_port"
      return 0
    fi
  fi
  local candidate="${GATEWAY_PORT:-}"
  if [[ "$candidate" =~ ^[0-9]+$ ]] && [[ "$candidate" -ge 1 ]] && [[ "$candidate" -le 65535 ]]; then
    printf '%s\n' "$candidate"
    return 0
  fi

  local parsed
  if parsed="$(read_env_value_from_runtime_files GATEWAY_PORT)"; then
    if [[ "$parsed" =~ ^[0-9]+$ ]] && [[ "$parsed" -ge 1 ]] && [[ "$parsed" -le 65535 ]]; then
      printf '%s\n' "$parsed"
      return 0
    fi
  fi

  if command -v launchctl >/dev/null 2>&1; then
    parsed="$(launchctl getenv GATEWAY_PORT 2>/dev/null || true)"
    parsed="$(strip_env_value "$parsed")"
    if [[ "$parsed" =~ ^[0-9]+$ ]] && [[ "$parsed" -ge 1 ]] && [[ "$parsed" -le 65535 ]]; then
      printf '%s\n' "$parsed"
      return 0
    fi
  fi

  local daemon_log="${NEXUS_LOG_DIR}/daemon.log"
  if [[ -f "$daemon_log" ]]; then
    parsed="$(awk '
      index($0, "gateway listening on ") {
        split($0, parts, ":")
        candidate = parts[length(parts)]
        gsub(/[^0-9].*$/, "", candidate)
        if (candidate != "") {
          port = candidate
        }
      }
      END { if (port != "") print port }
    ' "$daemon_log")"
    if [[ "$parsed" =~ ^[0-9]+$ ]] && [[ "$parsed" -ge 1 ]] && [[ "$parsed" -le 65535 ]]; then
      printf '%s\n' "$parsed"
      return 0
    fi
  fi

  printf '%s\n' "${DEFAULT_GATEWAY_PORT}"
}

resolve_sqlite_path() {
  local candidate="${SQLITE_PATH:-}"
  if [[ -n "$candidate" ]]; then
    printf '%s\n' "$candidate"
    return 0
  fi

  local env_file="${NEXUS_HOME}/.env"
  if [[ -f "$env_file" ]]; then
    local parsed
    parsed="$(awk -F= '/^[[:space:]]*SQLITE_PATH[[:space:]]*=/{sub(/^[[:space:]]*/, "", $2); sub(/[[:space:]]*$/, "", $2); print $2; exit}' "$env_file")"
    parsed="${parsed%\"}"
    parsed="${parsed#\"}"
    parsed="${parsed%\'}"
    parsed="${parsed#\'}"
    if [[ -n "$parsed" ]]; then
      printf '%s\n' "$parsed"
      return 0
    fi
  fi

  printf '%s\n' "${NEXUS_HOME}/data/nexus.sqlite3"
}

resolve_gateway_auth_token() {
  bitwarden_resolve_secret_value GATEWAY_AUTH_TOKEN
}

resolve_cli_script_path() {
  local relative_script="$1"
  local candidate="${repo_dir}/scripts/cli/${relative_script}"
  if [[ ! -f "${candidate}" ]]; then
    echo "CLI script not found: ${candidate}" >&2
    return 2
  fi
  printf '%s\n' "${candidate}"
}
run_repo_cmd() {
  cd "${repo_dir}"
  "$@"
}

run_env_cmd() {
  exec env \
    NEXUS_HOME="${NEXUS_HOME}" \
    CODEX_HOME="${CODEX_HOME}" \
    OPENCODE_HOME="${OPENCODE_HOME}" \
    OPENCODE_CONFIG="${OPENCODE_HOME}/opencode.json" \
    OPENCODE_CONFIG_DIR="${OPENCODE_HOME}" \
    NEXUS_WORKSPACE_DIR="${NEXUS_WORKSPACE_DIR}" \
    "$@"
}

# A live gateway publishes its port and credential (src/server/gateway-runtime-file.ts);
# the Node CLI reads it directly, so skip the slower config-based port lookup.
gateway_runtime_live() {
  local file="${NEXUS_HOME}/run/gateway-credential.json" pid
  [[ -f "${file}" && ! -L "${file}" ]] || return 1
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "${file}")"
  [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null
}

run_cli_node_tool() {
  local relative_script="$1"
  shift
  local script_path
  script_path="$(resolve_cli_script_path "${relative_script}")"
  if gateway_runtime_live; then
    run_repo_cmd run_env_cmd node "${script_path}" "$@"
    return
  fi
  local gateway_port
  gateway_port="$(resolve_gateway_port)"
  run_repo_cmd run_env_cmd env GATEWAY_PORT="${gateway_port}" node "${script_path}" "$@"
}

resolve_opencode_config_path() {
  if [[ -f "${OPENCODE_HOME}/opencode.jsonc" ]]; then
    printf '%s\n' "${OPENCODE_HOME}/opencode.jsonc"
    return 0
  fi
  printf '%s\n' "${OPENCODE_HOME}/opencode.json"
}

run_repo_tsx_tool() {
  local entrypoint="$1"
  shift
  local caller_cwd="${1:-}"
  shift || true
  local opencode_config_path
  opencode_config_path="$(resolve_opencode_config_path)"
  if [[ -n "${caller_cwd}" ]]; then
    run_repo_cmd exec env \
      NEXUS_HOME="${NEXUS_HOME}" \
      CODEX_HOME="${CODEX_HOME}" \
      OPENCODE_HOME="${OPENCODE_HOME}" \
      OPENCODE_CONFIG="${opencode_config_path}" \
      OPENCODE_CONFIG_DIR="${OPENCODE_HOME}" \
      NEXUS_WORKSPACE_DIR="${NEXUS_WORKSPACE_DIR}" \
      NEXUS_CALLER_CWD="${caller_cwd}" \
      pnpm exec tsx "${entrypoint}" "$@"
  fi
  run_repo_cmd run_env_cmd pnpm exec tsx "${entrypoint}" "$@"
}

resolve_backend_tool_commands() {
  local USER_HOME="${HOME}"
  local nvm_root backend_config commands
  nvm_root="$(launchd_resolve_nvm_root)"
  backend_config=""
  if [[ -f "${NEXUS_HOME}/config.jsonc" ]]; then
    backend_config="$(cd "${repo_dir}" && pnpm exec tsx scripts/config-cli.ts get backends 2>/dev/null || true)"
  fi
  if [[ -n "$backend_config" ]]; then
    commands="$(printf '%s' "$backend_config" | python3 -c '
import json, sys
try:
    config = json.load(sys.stdin)
    for name, key in (("codex", "CODEX_COMMAND"), ("opencode", "OPENCODE_COMMAND"), ("claude", "CLAUDE_COMMAND"), ("antigravity", "ANTIGRAVITY_COMMAND")):
        command = config.get(name, {}).get("command")
        if isinstance(command, str) and command:
            print(key + "\t" + command)
except (TypeError, ValueError):
    pass
' || true)"
    while IFS=$'\t' read -r name command; do
      [[ -n "$name" ]] && export "$name=$command"
    done <<< "$commands"
  fi
  PATH="$caller_path" launchd_export_optional_tool_command CODEX_COMMAND codex "$nvm_root"
  PATH="$caller_path" launchd_export_optional_tool_command OPENCODE_COMMAND opencode "$nvm_root"
  PATH="$caller_path" launchd_export_optional_tool_command CLAUDE_COMMAND claude "$nvm_root"
  PATH="$caller_path" launchd_export_optional_tool_command ANTIGRAVITY_COMMAND agy "$nvm_root"
}

backend_command_value() {
  local env_name="$1"
  local fallback="$2"
  local configured="${!env_name:-$fallback}"
  if [[ "$configured" == */* ]]; then
    [[ -x "$configured" ]] || return 1
    printf '%s\n' "$configured"
    return 0
  fi
  command -v "$configured" 2>/dev/null
}

backend_version() {
  local command_path="$1"
  shift
  "$command_path" "$@" --version 2>/dev/null | head -n 1
}

require_config_feature() {
  local feature_id="$1"
  local status=0
  run_repo_cmd pnpm exec tsx scripts/config-cli.ts is-feature-enabled "$feature_id" || status=$?
  if [[ "$status" -eq 0 ]]; then
    return 0
  fi
  if [[ "$status" -eq 3 ]]; then
    echo "feature_disabled: ${feature_id}. Enable with: nexusctl config set features.${feature_id} true" >&2
    exit 3
  fi
  echo "feature_check_failed: ${feature_id}" >&2
  exit "$status"
}

run_mobile() {
    caller_cwd="$(pwd -P)"
    require_config_feature mobile
    script_path="$(resolve_cli_script_path "mobile/mobile-tool.mjs")"
    run_repo_cmd exec env \
      NEXUS_HOME="${NEXUS_HOME}" \
      CODEX_HOME="${CODEX_HOME}" \
      OPENCODE_HOME="${OPENCODE_HOME}" \
      OPENCODE_CONFIG="${OPENCODE_HOME}/opencode.json" \
      OPENCODE_CONFIG_DIR="${OPENCODE_HOME}" \
      NEXUS_WORKSPACE_DIR="${NEXUS_WORKSPACE_DIR}" \
      NEXUS_CALLER_CWD="${caller_cwd}" \
      node "${script_path}" "$@"
}
