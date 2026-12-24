#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: run-supervised-server.sh <repo-dir> [--launchd-supervised]" >&2
  exit 2
fi

REPO_DIR="$1"
shift
NEXUS_HOME="${NEXUS_HOME:-}"
if [[ -z "$NEXUS_HOME" ]]; then
  echo "NEXUS_HOME is required" >&2
  exit 2
fi

LOG_DIR="${NEXUS_HOME}/logs"
SUPERVISOR_LOG="${LOG_DIR}/supervisor.log"
mkdir -p "$LOG_DIR"

timestamp() {
  date "+%Y-%m-%dT%H:%M:%S%z"
}

append_log() {
  local message="$1"
  printf '[%s] %s\n' "$(timestamp)" "$message" >>"$SUPERVISOR_LOG"
}

append_log "server.start pid=$$ repo=$REPO_DIR"
append_log "server.context pid=$$ ppid=${PPID:-unknown} cwd=$(pwd -P)"

prefix_log_stream() {
  local stream_name="$1"
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '[%s] [%s] %s\n' "$(timestamp)" "$stream_name" "$line"
  done
}

resolve_gateway_port() {
  local candidate="${GATEWAY_PORT:-}"
  if [[ "$candidate" =~ ^[0-9]+$ ]] && [[ "$candidate" -ge 1 ]] && [[ "$candidate" -le 65535 ]]; then
    printf '%s\n' "$candidate"
    return 0
  fi
  printf '%s\n' "18889"
}

port_in_use() {
  local port="$1"
  "$NODE_BIN" -e '
    const net = require("node:net");
    const port = Number(process.argv[1]);
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (code) => {
      socket.removeAllListeners();
      socket.destroy();
      process.exit(code);
    };
    socket.once("connect", () => done(0));
    socket.once("error", () => done(1));
    setTimeout(() => done(1), 500).unref();
  ' "$port" >/dev/null 2>&1
}

wait_for_gateway_port_release() {
  local port="$1"
  local tries="${2:-15}"
  local i=0
  while [[ "$i" -lt "$tries" ]]; do
    if ! port_in_use "$port"; then
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

cleanup_log_fifos() {
  if [[ -n "${stdout_log_pid:-}" ]]; then
    wait "${stdout_log_pid}" 2>/dev/null || true
    stdout_log_pid=""
  fi
  if [[ -n "${stderr_log_pid:-}" ]]; then
    wait "${stderr_log_pid}" 2>/dev/null || true
    stderr_log_pid=""
  fi
  if [[ -n "${log_fifo_dir:-}" ]]; then
    rm -rf "${log_fifo_dir}"
    log_fifo_dir=""
  fi
}

cleanup() {
  local code=$1
  if [[ -n "${node_pid:-}" ]] && ps -p "${node_pid}" >/dev/null 2>&1; then
    kill "${node_pid}" 2>/dev/null || true
    wait "${node_pid}" 2>/dev/null || true
  fi
  cleanup_log_fifos
  if [[ -n "${node_pid:-}" ]]; then
    append_log "server.exit pid=${node_pid} code=${code}"
  else
    append_log "server.exit pid=$$ code=${code}"
  fi
}

on_signal() {
  local sig="$1"
  append_log "server.signal pid=$$ signal=${sig} ppid=${PPID:-unknown}"
  cleanup 143
  exit 143
}

trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap 'on_signal HUP' HUP
trap 'on_signal QUIT' QUIT

set +e
cd "$REPO_DIR"
NODE_BIN="${NODE_BIN:-node}"
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  append_log "server.start_failed node_missing node_bin=${NODE_BIN}"
  exit 127
fi
# Resolve shim wrappers (e.g. Volta/asdf/mise) that spawn Node as a child
# instead of exec'ing it, preserving process.ppid === preflight supervisor PID.
resolved_node_bin="$("$NODE_BIN" -e 'process.stdout.write(process.execPath)' 2>/dev/null || true)"
if [[ "$resolved_node_bin" == /* && -x "$resolved_node_bin" ]]; then
  NODE_BIN="$resolved_node_bin"
fi

gateway_port="$(resolve_gateway_port)"
if ! wait_for_gateway_port_release "$gateway_port" 15; then
  append_log "server.start_failed port_busy port=${gateway_port}"
  exit 1
fi

NODE_OPTIONS_WITH_WARNING_FILTER="${NODE_OPTIONS:-}"
if [[ "${NODE_OPTIONS_WITH_WARNING_FILTER}" != *"--disable-warning=ExperimentalWarning"* ]]; then
  if [[ -n "${NODE_OPTIONS_WITH_WARNING_FILTER}" ]]; then
    NODE_OPTIONS_WITH_WARNING_FILTER="${NODE_OPTIONS_WITH_WARNING_FILTER} --disable-warning=ExperimentalWarning"
  else
    NODE_OPTIONS_WITH_WARNING_FILTER="--disable-warning=ExperimentalWarning"
  fi
fi

# Claim a selected release before spawning it. A crash even during module
# evaluation or configuration resolution cannot cause repeated candidate boots.
if [[ -L "$NEXUS_HOME/runtime/current" || -e "$NEXUS_HOME/runtime/handoff.json" ]]; then
  if ! "$NODE_BIN" "$REPO_DIR/scripts/runtime-release.mjs" preflight "$NEXUS_HOME" "$REPO_DIR" "$$"; then
    append_log "server.start_blocked release_handoff"
    exit 78
  fi
  # An older release prepares its successor with its own installer. Once the
  # selected release is verified, reconcile owned wrappers using the new code
  # before any native process or managed task can use them.
  if ! bash "$REPO_DIR/scripts/install-cli.sh" "$NEXUS_HOME" preserve preserve; then
    append_log "server.start_blocked cli_wrapper_reconciliation"
    exit 78
  fi
fi

# Avoid bash 3.2 process substitution (> >(...)) on the backgrounded gateway:
# it inserts an intermediate subshell and breaks process.ppid === preflight PID.
log_fifo_dir="$(mktemp -d "${TMPDIR:-/tmp}/nexus-log-XXXXXX")"
out_fifo="${log_fifo_dir}/stdout"
err_fifo="${log_fifo_dir}/stderr"
mkfifo -m 600 "$out_fifo" "$err_fifo"
prefix_log_stream stdout <"$out_fifo" &
stdout_log_pid=$!
prefix_log_stream stderr <"$err_fifo" >&2 &
stderr_log_pid=$!

NODE_OPTIONS="${NODE_OPTIONS_WITH_WARNING_FILTER}" "$NODE_BIN" dist/src/server/index.js "$@" \
  >"$out_fifo" 2>"$err_fifo" &
node_pid=$!
append_log "server.child_started name=gateway pid=${node_pid}"

wait "$node_pid"
code=$?
set -e

if [[ -n "${node_pid}" ]] && ps -p "${node_pid}" >/dev/null 2>&1; then
  kill "${node_pid}" 2>/dev/null || true
  wait "${node_pid}" 2>/dev/null || true
fi
cleanup_log_fifos

append_log "server.exit code=${code}"
exit "$code"
