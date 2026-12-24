#!/usr/bin/env bash

# shellcheck shell=bash

bitwarden_load_runtime_env_files() {
  local home_dir="$1"
  local repo_dir loader_file env_data key value
  repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
  loader_file="${repo_dir}/dist/scripts/load-runtime-env.js"
  if [[ ! -f "$loader_file" ]]; then
    echo "Runtime configuration loader missing; run pnpm build in ${repo_dir}" >&2
    return 1
  fi
  env_data="$(mktemp)"
  chmod 600 "$env_data"
  if ! NEXUS_HOME="$home_dir" "${NODE_BIN:-node}" "$loader_file" "$repo_dir" "$env_data"; then
    rm -f "$env_data"
    return 1
  fi
  while IFS= read -r -d '' key && IFS= read -r -d '' value; do
    export "$key=$value"
  done < "$env_data"
  rm -f "$env_data"

}

# Trusted callers capture this private stream; never invoke it as a user-facing value command.
bitwarden_resolve_secret_value() {
  local repo_dir
  repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
  NEXUS_HOME="${NEXUS_HOME:-$HOME/.nexus}" "${NODE_BIN:-node}" "${repo_dir}/scripts/cli/lib/resolve-runtime-secret.mjs" "$1"
}
