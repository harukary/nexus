#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
source "$(cd "$(dirname "$0")" && pwd -P)/lib/launchd-common.sh"

fail() {
  launchd_fail "setup-launchd-watchdog" "$@"
}

usage() {
  cat <<'EOF'
Usage:
  scripts/setup-launchd-watchdog.sh install [--home <path>] [--interval-sec <n>] [--label <launchd-label>]
  scripts/setup-launchd-watchdog.sh uninstall [--label <launchd-label>]
  scripts/setup-launchd-watchdog.sh status [--label <launchd-label>]

Defaults:
  --home ~/.nexus
  --interval-sec 30
  --label com.nexus.watchdog
EOF
}

command_name="${1:-}"
shift || true

home="~/.nexus"
interval_sec="30"
label="com.nexus.watchdog"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      [[ $# -ge 2 ]] || fail "--home requires a value"
      home="$2"
      shift 2
      ;;
    --interval-sec)
      [[ $# -ge 2 ]] || fail "--interval-sec requires a value"
      interval_sec="$2"
      shift 2
      ;;
    --label)
      [[ $# -ge 2 ]] || fail "--label requires a value"
      label="$2"
      shift 2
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

home_abs="$(launchd_expand_tilde "$home")"
plist_dir="${HOME}/Library/LaunchAgents"
plist_path="${plist_dir}/${label}.plist"
watchdog_log_dir="${home_abs}/logs"
watchdog_log="${watchdog_log_dir}/watchdog.log"
service_target="$(launchd_service_target "$label")"

case "$command_name" in
  install)
    [[ "$interval_sec" =~ ^[0-9]+$ ]] || fail "--interval-sec must be numeric"
    [[ -x "${home_abs}/bin/nexusctl" ]] || fail "nexus wrapper not found: ${home_abs}/bin/nexusctl"
    mkdir -p "${plist_dir}" "${watchdog_log_dir}"
    launchd_write_plist \
      "${plist_path}" \
      "${label}" \
      "${watchdog_log}" \
      "${watchdog_log}" \
      "  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${interval_sec}</integer>" \
      "/bin/bash" \
      "-lc" \
      "NEXUS_HOME=$(printf '%q' "${home_abs}") $(printf '%q' "${home_abs}/bin/nexusctl") ensure >> $(printf '%q' "${watchdog_log}") 2>&1"

    launchd_bootout "${plist_path}" "${service_target}"
    launchd_bootstrap "${plist_path}"
    launchd_kickstart "${service_target}"
    echo "installed: ${plist_path}"
    ;;
  uninstall)
    launchd_bootout "${plist_path}" "${service_target}"
    rm -f "${plist_path}"
    echo "uninstalled: ${plist_path}"
    ;;
  status)
    if [[ -f "${plist_path}" ]]; then
      echo "plist: ${plist_path}"
    else
      echo "plist: missing (${plist_path})"
    fi
    launchd_print_status "${label}"
    ;;
  *)
    usage
    exit 2
    ;;
esac
