#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
source "$(cd "$(dirname "$0")" && pwd -P)/lib/launchd-common.sh"
# shellcheck disable=SC1091
source "$(cd "$(dirname "$0")" && pwd -P)/lib/bitwarden-secrets.sh"

fail() {
  launchd_fail "setup-launchd-service" "$@"
}

usage() {
  cat <<'EOF'
Usage:
  scripts/setup-launchd-service.sh install [--home <path>] [--repo-dir <path>] [--label <launchd-label>] [--start]
  scripts/setup-launchd-service.sh uninstall [--home <path>] [--repo-dir <path>] [--label <launchd-label>]
  scripts/setup-launchd-service.sh status [--home <path>] [--repo-dir <path>] [--label <launchd-label>]
  scripts/setup-launchd-service.sh start|stop|restart [--home <path>] [--repo-dir <path>] [--label <launchd-label>]

Defaults:
  --home ~/.nexus (default)
  --repo-dir <this script's repository root>
  --label com.nexus.gateway
EOF
}

command_name="${1:-}"
shift || true

home="${NEXUS_HOME:-}"
repo_dir="$(cd "$(dirname "$0")/.." && pwd -P)"
label="com.nexus.gateway"
start_immediately="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      [[ $# -ge 2 ]] || fail "--home requires a value"
      home="$2"
      shift 2
      ;;
    --label)
      [[ $# -ge 2 ]] || fail "--label requires a value"
      label="$2"
      shift 2
      ;;
    --repo-dir)
      [[ $# -ge 2 ]] || fail "--repo-dir requires a value"
      repo_dir="$2"
      shift 2
      ;;
    --start)
      start_immediately="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1"
      ;;
  esac
done

[[ -n "$command_name" ]] || { usage; exit 2; }
if [[ -z "$home" ]]; then home="${HOME}/.nexus"; fi

home_abs="$(cd "$(launchd_expand_tilde "$home")" && pwd -P)"
[[ "$label" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "invalid launchd label"
repo_abs="$(launchd_expand_tilde "$repo_dir")"
if [[ "${repo_abs}" != /* ]]; then
  repo_abs="$(cd "$repo_abs" && pwd -P)"
else
  repo_abs="$(cd "$repo_abs" && pwd -P)"
fi
# Persist a stable path for managed releases, not the physical generation.
active_repo="$home_abs/runtime/current"
if [[ -L "$active_repo" && "$(cd "$active_repo" && pwd -P)" == "$repo_abs" ]]; then
  repo_abs="$active_repo"
fi
plist_dir="${HOME}/Library/LaunchAgents"
plist_path="${plist_dir}/${label}.plist"
proxy_label="${label}.control-proxy"
proxy_plist_path="${plist_dir}/${proxy_label}.plist"
launcher="${repo_abs}/scripts/run-gateway-launchd.sh"
log_dir="${home_abs}/logs"
log_path="${log_dir}/daemon.log"
domain_target="gui/$(id -u)"
service_target="${domain_target}/${label}"
proxy_service_target="${domain_target}/${proxy_label}"

audit_launchd_action() {
  local action="$1"
  shift || true
  local parent_pid="${PPID:-}"
  local parent_cmd=""
  parent_cmd="$(launchd_parent_command "$parent_pid")"
  launchd_append_audit_log \
    "$home_abs" \
    "source=setup-launchd-service action=${action} pid=$$ ppid=${parent_pid:-unknown} user=$(whoami) cwd=$(pwd -P) label=${label} repo=${repo_abs} plist=${plist_path} service=${service_target} parent_cmd=$(printf '%q' "${parent_cmd:-unknown}") $*"
}

resolve_gateway_port() {
  local configured_port
  if [[ -f "${home_abs}/config.jsonc" && -f "${repo_abs}/scripts/config-cli.ts" ]]; then
    configured_port="$(cd "$repo_abs" && NEXUS_HOME="$home_abs" pnpm exec tsx scripts/config-cli.ts get server.port 2>/dev/null)" || configured_port=""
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
  printf '%s\n' "18889"
}

wait_for_gateway_health() {
  local wait_left="${1:-90}"
  local port
  port="$(resolve_gateway_port)"
  local i=0
  while [[ "$i" -lt "$wait_left" ]]; do
    if command -v curl >/dev/null 2>&1; then
      if curl -sS --max-time 1 "http://127.0.0.1:${port}/health" 2>/dev/null | grep -q '"ok":true'; then
        return 0
      fi
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

wait_for_gateway_port_release() {
  local wait_left="${1:-15}"
  local port
  port="$(resolve_gateway_port)"
  local i=0
  while [[ "$i" -lt "$wait_left" ]]; do
    if ! lsof -nP -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

# Never operate on a service registered for a different installation.
verify_gateway_owner() {
  if [[ -f "$plist_path" ]]; then
    local owned_home owned_repo owned_launcher
    owned_home="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$plist_path" 2>/dev/null || true)"
    owned_repo="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:3' "$plist_path" 2>/dev/null || true)"
    owned_launcher="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$plist_path" 2>/dev/null || true)"
    [[ -n "$owned_home" && -n "$owned_repo" && "$owned_launcher" == "$owned_repo/scripts/run-gateway-launchd.sh" ]] ||
      fail "launchd service $label has no verified installation owner"
    owned_home="$(cd "$owned_home" 2>/dev/null && pwd -P)" || fail "launchd service $label has no verified home"
    [[ -d "$owned_repo" ]] || fail "launchd service $label has no verified repository"
    if [[ "$repo_abs" != "$active_repo" ]]; then
      owned_repo="$(cd "$owned_repo" 2>/dev/null && pwd -P)" || fail "launchd service $label has no verified repository"
    fi
    [[ "$owned_home" == "$home_abs" && "$owned_repo" == "$repo_abs" ]] ||
      fail "launchd service $label belongs to another installation"
  elif [[ "$command_name" != "install" ]] || launchctl print "$service_target" >/dev/null 2>&1; then
    fail "launchd service $label has no verified installation plist"
  fi
}

# Preserve a signed .app wrapper when installed so macOS TCC attributes child
# scripts and node processes to the app bundle instead of a bare node binary.
resolve_gateway_program() {
  local default_wrapper="${HOME}/Applications/NexusGateway.app/Contents/MacOS/NexusGateway"
  if [[ "$label" == "com.nexus.gateway" && -x "$default_wrapper" ]]; then
    printf '%s\n' "$default_wrapper"
    return 0
  fi
  if [[ -f "$plist_path" ]]; then
    local existing_program
    existing_program="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$plist_path" 2>/dev/null || true)"
    if [[ "$existing_program" == *.app/Contents/MacOS/* && -x "$existing_program" ]]; then
      printf '%s\n' "$existing_program"
      return 0
    fi
  fi
  printf '%s\n' "/bin/bash"
}

write_gateway_plist() {
  local gateway_program
  gateway_program="$(resolve_gateway_program)"
  launchd_write_plist \
    "$plist_path" \
    "${label}" \
    "${log_path}" \
    "${log_path}" \
    "  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>" \
    "${gateway_program}" \
    "${launcher}" \
    "${home_abs}" \
    "${repo_abs}" \
    "${label}"
}

# Retire the old proxy on installation maintenance, without touching other jobs.
remove_retired_proxy() {
  launchd_bootout "$proxy_plist_path" "$proxy_service_target"
  rm -f "$proxy_plist_path"
}

case "$command_name" in
  install|start|stop|restart|uninstall) verify_gateway_owner ;;
esac
case "$command_name" in
  install|start|stop|restart)
    launchd_select_installation_env "$home_abs"
    bitwarden_load_runtime_env_files "$home_abs" || fail "runtime configuration could not be loaded"
    ;;
esac

case "$command_name" in
  install)
    audit_launchd_action "install" "start_immediately=${start_immediately}"
    [[ -x "$launcher" ]] || fail "launcher not executable: $launcher"
    mkdir -p "$plist_dir" "$log_dir"
    # RunAtLoad and KeepAlive already start the registered service. Never
    # replace a loaded job (or kickstart -k a candidate booting for the first time).
    if launchctl print "$service_target" >/dev/null 2>&1; then
      fail "stop the registered service before reinstalling: $label"
    fi
    wait_for_gateway_port_release 15 || fail "gateway port did not become available: $label"
    write_gateway_plist
    launchd_bootstrap "$plist_path"
    remove_retired_proxy
    if [[ "$start_immediately" == "true" ]]; then
      wait_for_gateway_health || {
        echo "gateway health check failed after install start: ${label}" >&2
        exit 3
      }
    fi
    echo "installed: ${plist_path}"
    ;;
  uninstall)
    audit_launchd_action "uninstall"
    launchd_bootout "$plist_path" "$service_target"
    remove_retired_proxy
    rm -f "$plist_path"
    echo "uninstalled: ${plist_path}"
    ;;
  status)
    audit_launchd_action "status"
    if [[ -f "$plist_path" ]]; then
      echo "plist: ${plist_path}"
    else
      echo "plist: missing (${plist_path})"
    fi
    launchd_print_status "${label}"
    ;;
  start)
    audit_launchd_action "start"
    # A loaded job can be in a slow startup or waiting for KeepAlive. Start
    # is idempotent and waits; only an explicit restart replaces it.
    if ! launchctl print "$service_target" >/dev/null 2>&1; then
      wait_for_gateway_port_release 15 || fail "gateway port did not become available: $label"
      write_gateway_plist
      launchd_bootstrap "$plist_path"
    fi
    wait_for_gateway_health || {
      echo "gateway health check failed after start: ${label}" >&2
      exit 3
    }
    remove_retired_proxy
    echo "started: ${label}"
    ;;
  stop)
    audit_launchd_action "stop"
    launchd_bootout "$plist_path" "$service_target"
    remove_retired_proxy
    echo "stopped: ${label}"
    ;;
  restart)
    audit_launchd_action "restart"
    launchd_bootout "$plist_path" "$service_target"
    if ! wait_for_gateway_port_release 15; then
      echo "gateway port did not close after restart bootout: ${label}" >&2
      exit 4
    fi
    write_gateway_plist
    launchd_bootstrap "$plist_path"
    wait_for_gateway_health || {
      echo "gateway health check failed after restart: ${label}" >&2
      exit 3
    }
    remove_retired_proxy
    echo "restarted: ${label}"
    ;;
  *)
    usage
    exit 2
    ;;
esac
