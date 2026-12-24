#!/usr/bin/env bash

# shellcheck shell=bash

launchd_expand_tilde() {
  case "$1" in
    "~") printf '%s\n' "${HOME}" ;;
    "~"/*) printf '%s/%s\n' "${HOME}" "${1#~/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

launchd_fail() {
  local prefix="$1"
  shift
  echo "${prefix}: $*" >&2
  exit 1
}

launchd_domain_target() {
  printf 'gui/%s\n' "$(id -u)"
}

launchd_service_target() {
  local label="$1"
  printf '%s/%s\n' "$(launchd_domain_target)" "$label"
}

launchd_bootout() {
  local plist_path="$1"
  local service_target="$2"
  local domain_target
  domain_target="$(launchd_domain_target)"
  launchctl bootout "${domain_target}" "${plist_path}" >/dev/null 2>&1 || true
  launchctl bootout "${service_target}" >/dev/null 2>&1 || true
}

launchd_bootstrap() {
  local plist_path="$1"
  launchctl bootstrap "$(launchd_domain_target)" "${plist_path}"
}

launchd_kickstart() {
  local service_target="$1"
  launchctl kickstart -k "${service_target}" >/dev/null 2>&1 || true
}

launchd_print_status() {
  local label="$1"
  launchctl list | awk -v label="${label}" '$3 == label'
}

launchd_timestamp() {
  date "+%Y-%m-%dT%H:%M:%S%z"
}

launchd_audit_log_path() {
  local home_dir="$1"
  printf '%s\n' "${home_dir%/}/logs/launchd-audit.log"
}

launchd_parent_command() {
  local parent_pid="${1:-}"
  if [[ -z "$parent_pid" ]]; then
    return 0
  fi
  # Executable name only: parent arguments can carry secrets.
  ps -o comm= -p "$parent_pid" 2>/dev/null | head -n 1 | tr '\n' ' '
}

launchd_append_audit_log() {
  local home_dir="$1"
  shift
  local audit_log
  audit_log="$(launchd_audit_log_path "$home_dir")"
  mkdir -p "$(dirname "$audit_log")"
  printf '[%s] %s\n' "$(launchd_timestamp)" "$*" >>"$audit_log"
}

launchd_prefix_log_stream() {
  local stream_name="$1"
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '[%s] [%s] %s\n' "$(launchd_timestamp)" "$stream_name" "$line"
  done
}

launchd_xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  printf '%s' "$value"
}

launchd_write_plist() {
  local plist_path="$1"
  local label="$2"
  local stdout_path="$3"
  local stderr_path="$4"
  local extras_xml="$5"
  shift 5

  {
    cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(launchd_xml_escape "$label")</string>
  <key>ProgramArguments</key>
  <array>
EOF
    local arg
    for arg in "$@"; do
      printf '    <string>%s</string>\n' "$(launchd_xml_escape "$arg")"
    done
    cat <<EOF
  </array>
  <key>StandardOutPath</key>
  <string>$(launchd_xml_escape "$stdout_path")</string>
  <key>StandardErrorPath</key>
  <string>$(launchd_xml_escape "$stderr_path")</string>
${extras_xml}
</dict>
</plist>
EOF
  } >"$plist_path"
}

# A launchd job is registered for one installation. GUI-domain exports (for
# example CODEX_HOME from another app) must not select another installation's
# state, listener, or authentication token. Load those from the selected home.
# Keep the ordinary environment and explicitly configured Bitwarden bootstrap.
launchd_select_installation_env() {
  unset NEXUS_CONTEXT_HOME NEXUS_REPO_DIR NEXUS_REPO_ROOT NEXUS_WORKSPACE_DIR NEXUS_BASE_URL
  unset GATEWAY_HOST GATEWAY_PORT PUBLIC_BASE_URL GATEWAY_AUTH_TOKEN SQLITE_PATH
  unset CODEX_HOME CODEX_WORKSPACE_PATH CLAUDE_HOME CLAUDE_CONFIG_DIR
  unset OPENCODE_HOME OPENCODE_CONFIG OPENCODE_CONFIG_DIR
  export NEXUS_HOME="$1"
}

launchd_init_runtime_env() {
  local home_dir="$1"
  export NEXUS_HOME="${home_dir%/}"
  export HOME="${HOME:-/Users/$(whoami)}"
  export USER_HOME="${HOME}"
  export PATH="${USER_HOME}/.local/bin:${USER_HOME}/.volta/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
}

launchd_resolve_nvm_root() {
  printf '%s\n' "${USER_HOME}/.nvm/versions/node"
}

launchd_nvm_default_version_bin_dir() {
  local nvm_root="$1"
  local alias_file="${USER_HOME}/.nvm/alias/default"
  local alias_value="" dir="" match=""
  if [[ -f "$alias_file" ]]; then
    alias_value="$(tr -d '[:space:]' <"$alias_file")"
  fi
  if [[ -z "$alias_value" || "$alias_value" == *"*"* || "$alias_value" == "lts"* ]]; then
    return 1
  fi
  shopt -s nullglob
  for dir in "$nvm_root"/"v${alias_value#v}"*/bin; do
    [[ -d "$dir" && -x "$dir/node" ]] || continue
    match="$dir"
  done
  shopt -u nullglob
  [[ -n "$match" ]] || return 1
  printf '%s\n' "$match"
}

launchd_prepend_nvm_bin() {
  local nvm_root="$1"
  if [[ ! -d "$nvm_root" ]]; then
    return 1
  fi
  local selected_bin=""
  # Prefer the node version behind the nvm default alias, because that is what
  # the interactive shell puts on PATH as the global CLI source. Fall back to
  # the latest installed version only when the alias is missing or unresolved.
  selected_bin="$(launchd_nvm_default_version_bin_dir "$nvm_root" || true)"
  if [[ -z "$selected_bin" ]]; then
    local latest_nvm_node=""
    latest_nvm_node="$(launchd_latest_nvm_tool "$nvm_root" node || true)"
    if [[ -z "$latest_nvm_node" || ! -x "$latest_nvm_node" ]]; then
      return 1
    fi
    selected_bin="$(cd "$(dirname "$latest_nvm_node")" && pwd -P)"
  fi
  export PATH="${selected_bin}:${PATH}"
  printf '%s\n' "$selected_bin"
}

launchd_resolve_node_bin() {
  local nvm_root="$1"
  local node_bin="${NODE_BIN:-$(command -v node 2>/dev/null || true)}"
  if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
    for candidate in \
      "${USER_HOME}/.volta/bin/node" \
      "${USER_HOME}/.local/bin/node" \
      "/opt/homebrew/bin/node" \
      "/usr/local/bin/node" \
      "/usr/bin/node" \
      "/bin/node"; do
      if [[ -x "$candidate" ]]; then
        node_bin="$candidate"
        break
      fi
    done
  fi
  if [[ ( -z "$node_bin" || ! -x "$node_bin" ) && -d "$nvm_root" ]]; then
    local latest_nvm_node=""
    latest_nvm_node="$(launchd_latest_nvm_tool "$nvm_root" node || true)"
    if [[ -n "$latest_nvm_node" && -x "$latest_nvm_node" ]]; then
      node_bin="$latest_nvm_node"
    fi
  fi
  if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
    return 1
  fi
  export NODE_BIN="$node_bin"
  local node_bin_dir=""
  node_bin_dir="$(cd "$(dirname "$node_bin")" && pwd -P)"
  export PATH="${node_bin_dir}:${PATH}"
  printf '%s\n' "$node_bin"
}

launchd_resolve_tool_bin() {
  local tool_name="$1"
  local nvm_root="$2"
  local resolved=""
  resolved="$(command -v "$tool_name" 2>/dev/null || true)"
  if [[ -n "$resolved" && -x "$resolved" ]]; then
    printf '%s\n' "$resolved"
    return 0
  fi
  if [[ -d "$nvm_root" ]]; then
    local latest_nvm_tool=""
    latest_nvm_tool="$(launchd_latest_nvm_tool "$nvm_root" "$tool_name" || true)"
    if [[ -n "$latest_nvm_tool" && -x "$latest_nvm_tool" ]]; then
      printf '%s\n' "$latest_nvm_tool"
      return 0
    fi
  fi
  for candidate in \
    "${USER_HOME}/.opencode/bin/${tool_name}" \
    "${USER_HOME}/.local/bin/${tool_name}" \
    "${USER_HOME}/.volta/bin/${tool_name}" \
    "/opt/homebrew/bin/${tool_name}" \
    "/usr/local/bin/${tool_name}"; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

launchd_latest_nvm_tool() {
  local nvm_root="$1"
  local tool_name="$2"
  local latest=""
  local candidate
  shopt -s nullglob
  for candidate in "$nvm_root"/*/bin/"$tool_name"; do
    if [[ -x "$candidate" ]]; then
      latest="$candidate"
    fi
  done
  shopt -u nullglob
  [[ -n "$latest" ]] || return 1
  printf '%s\n' "$latest"
}

launchd_export_optional_tool_command() {
  local env_var="$1"
  local tool_name="$2"
  local nvm_root="$3"
  local current="${!env_var:-}"
  if [[ -n "$current" && "$current" != "$tool_name" ]]; then
    return 0
  fi
  local resolved=""
  resolved="$(launchd_resolve_tool_bin "$tool_name" "$nvm_root" 2>/dev/null || true)"
  if [[ -n "$resolved" ]]; then
    export "${env_var}=${resolved}"
  fi
}

launchd_env_value_from_file() {
  local env_file="$1"
  local key="$2"
  if [[ ! -f "$env_file" ]]; then
    return 1
  fi
  awk -F= -v key="$key" '
    $1 ~ "^[[:space:]]*" key "[[:space:]]*$" {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", $2);
      print $2;
      exit
    }
  ' "$env_file"
}

launchd_resolve_repo_dir() {
  local home_dir="$1"
  local explicit_repo_dir="$2"
  local env_file="${home_dir}/.env"
  local repo_dir="$explicit_repo_dir"

  if [[ -z "$repo_dir" ]]; then
    if [[ -n "${NEXUS_REPO_DIR:-}" ]]; then
      repo_dir="${NEXUS_REPO_DIR}"
    else
      repo_dir="$(launchd_env_value_from_file "$env_file" "NEXUS_REPO_DIR" || true)"
    fi
  fi

  if [[ -z "$repo_dir" && -d "${USER_HOME}/workspace/nexus" ]]; then
    repo_dir="${USER_HOME}/workspace/nexus"
  fi
  if [[ -z "$repo_dir" ]]; then
    return 1
  fi
  if [[ "${repo_dir}" != /* ]]; then
    repo_dir="${home_dir}/${repo_dir}"
  fi
  if [[ ! -d "$repo_dir" ]]; then
    return 1
  fi
  repo_dir="$(cd "$repo_dir" && pwd -P)"
  export NEXUS_REPO_DIR="$repo_dir"
  printf '%s\n' "$repo_dir"
}
