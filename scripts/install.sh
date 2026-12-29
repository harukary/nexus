#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "install.sh: $*" >&2
  exit 1
}

# Keep a checkout install on its existing TSX route. A verified package runs its
# own compiled installer helper, never a nearby development checkout.
run_install_config() (
  cd "$repo_dir"
  if [[ -n "$release_root" ]]; then
    NEXUS_HOME="$home_abs" node dist/scripts/config-cli.js "$@"
  else
    NEXUS_HOME="$home_abs" pnpm exec tsx scripts/config-cli.ts "$@"
  fi
)

run_install_context() (
  local script="$1"
  cd "$repo_dir"
  if [[ -n "$release_root" ]]; then
    set -- node "dist/scripts/$script.js"
  else
    set -- pnpm exec tsx "scripts/$script.ts"
  fi
  NEXUS_HOME="$home_abs" \
    NEXUS_CONTEXT_HOME="$nexus_runtime_root" \
    CODEX_HOME="$codex_home" \
    OPENCODE_HOME="${home_abs}/.config/opencode" \
    CLAUDE_HOME="${home_abs}/.claude" \
    "$@"
)

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL <install.sh> | bash

Options (as environment variables or flags):
  --home <path>           Default: ~/.nexus
  --repo-url <url>        Default: https://github.com/harukary/nexus.git
  --repo-dir <path>       Default: ~/workspace/nexus
  --ref <git-ref>         Default: main (development source only)
  --release-root <path>   Verified staged Host package (no source build)
  --start <true|false>    Default: false. When true, install + start and wait for health.
  --link-local-bin <true|false>  Default: true  (link nexus and nexusctl under ~/.local/bin)
  --link-common-bin <true|false> Default: true  (also link from a writable common PATH bin)
  --write-shellrc <true|false>   Default: true (append PATH export to ~/.zshrc or ~/.bashrc)
  --shellrc <path>              (used when --write-shellrc true)

Prerequisites:
  git, node (>=22.13.0), pnpm (>=10)
  one backend CLI: claude, codex, opencode, or agy (required when --start true;
  a fresh config.jsonc enables only the first one detected in that order)
EOF
}

expand_tilde() {
  local value="$1"
  if [[ "$value" == "~" ]]; then
    printf '%s' "${HOME}"
    return 0
  fi
  if [[ "$value" == "~/"* ]]; then
    printf '%s' "${HOME}/${value:2}"
    return 0
  fi
  printf '%s' "$value"
}

require_cmd() {
  local name="$1"
  command -v "$name" >/dev/null 2>&1 || fail "missing command: $name"
}

is_true_false() {
  local v="$1"
  [[ "$v" == "true" || "$v" == "false" ]]
}

major_version() {
  # Extract major from strings like v22.11.0 or 10.6.1
  local v="$1"
  v="${v#v}"
  printf '%s' "$v" | awk -F. '{print $1}'
}

check_version_ge() {
  local name="$1"
  local got="$2"
  local want_major="$3"
  local got_major
  got_major="$(major_version "$got")"
  [[ "$got_major" =~ ^[0-9]+$ ]] || fail "cannot parse $name version: $got"
  if (( got_major < want_major )); then
    fail "$name version too old: $got (need >=${want_major}.x)"
  fi
}

set_env_kv() {
  local file="$1"
  local key="$2"
  local value="$3"

  [[ -f "$file" ]] || touch "$file"
  local tmp
  tmp="$(mktemp)"
  # The value can be a secret: pass it through the environment, never argv.
  NEXUS_KV_VALUE="$value" awk -v k="$key" '
    BEGIN { found=0; v=ENVIRON["NEXUS_KV_VALUE"] }
    {
      if ($0 ~ ("^" k "=")) { print k "=" v; found=1; next }
      print
    }
    END { if (found==0) print k "=" v }
  ' "$file" >"$tmp"
  mv "$tmp" "$file"
}

gen_token_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
    return 0
  fi
  node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))'
}

read_env_value() {
  local file="$1"
  local key="$2"
  [[ -f "$file" ]] || return 0
  # First matching KEY=... (no export prefix supported; dotenv-like only)
  local line
  line="$(awk -v k="$key" 'index($0, k "=")==1 { print; exit }' "$file" || true)"
  if [[ -z "$line" ]]; then
    return 0
  fi
  printf '%s' "${line#*=}"
}

detect_shellrc() {
  local shell="${SHELL:-}"
  if [[ "$shell" == *"zsh" ]]; then
    printf '%s' "${HOME}/.zshrc"
    return 0
  fi
  printf '%s' "${HOME}/.bashrc"
}

ensure_shellrc_path() {
  local rc="$1"
  local path_entry="$2"

  [[ -n "$rc" ]] || fail "shellrc path is empty"
  touch "$rc"

  if grep -F "$path_entry" "$rc" >/dev/null 2>&1; then
    return 0
  fi

  {
    echo ""
    echo "# nexus (added by install.sh)"
    echo "export PATH=\"${path_entry}:\$PATH\""
  } >>"$rc"
}

copy_if_missing_from_template() {
  local dest="$1"
  local src="$2"
  local label="$3"
  if [[ -f "$dest" ]]; then
    return 0
  fi
  [[ -f "$src" ]] || fail "missing ${label} template: $src"
  echo "Creating ${label}: $dest" >&2
  cp "$src" "$dest"
}

home="${NEXUS_HOME:-}"
repo_url="${NEXUS_REPO_URL:-https://github.com/harukary/nexus.git}"
repo_dir=""
release_root=""
ref="${NEXUS_REF:-main}"
auth_token="${GATEWAY_AUTH_TOKEN:-}"
start="false"
link_local_bin="true"
link_common_bin="true"
write_shellrc="true"
shellrc_path=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      [[ $# -ge 2 ]] || fail "--home requires a value"
      home="$2"
      shift 2
      ;;
    --repo-url)
      [[ $# -ge 2 ]] || fail "--repo-url requires a value"
      repo_url="$2"
      shift 2
      ;;
    --repo-dir)
      [[ $# -ge 2 ]] || fail "--repo-dir requires a value"
      repo_dir="$2"
      shift 2
      ;;
    --release-root)
      [[ $# -ge 2 ]] || fail "--release-root requires a value"
      release_root="$2"
      shift 2
      ;;
    --ref)
      [[ $# -ge 2 ]] || fail "--ref requires a value"
      ref="$2"
      shift 2
      ;;
    --start)
      [[ $# -ge 2 ]] || fail "--start requires true|false"
      start="$2"
      is_true_false "$start" || fail "--start must be true|false"
      shift 2
      ;;
    --link-local-bin)
      [[ $# -ge 2 ]] || fail "--link-local-bin requires true|false"
      link_local_bin="$2"
      is_true_false "$link_local_bin" || fail "--link-local-bin must be true|false"
      shift 2
      ;;
    --link-common-bin)
      [[ $# -ge 2 ]] || fail "--link-common-bin requires true|false"
      link_common_bin="$2"
      is_true_false "$link_common_bin" || fail "--link-common-bin must be true|false"
      shift 2
      ;;
    --write-shellrc)
      [[ $# -ge 2 ]] || fail "--write-shellrc requires true|false"
      write_shellrc="$2"
      is_true_false "$write_shellrc" || fail "--write-shellrc must be true|false"
      shift 2
      ;;
    --shellrc)
      [[ $# -ge 2 ]] || fail "--shellrc requires a value"
      shellrc_path="$2"
      shift 2
      ;;
    -h|--help|help)
      usage
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

if [[ "$start" == "true" && "$(uname -s)" != "Darwin" ]]; then
  fail "--start true requires macOS launchd. Use --start false and the documented foreground startup on supported hosts."
fi
[[ -n "$release_root" ]] || require_cmd git
require_cmd node
require_cmd pnpm

check_version_ge node "$(node -v)" 22
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)' || fail "node >=22.13.0 is required"
check_version_ge pnpm "$(pnpm -v)" 10

legacy_checkout=""
if [[ -n "$release_root" && -n "$repo_dir" ]]; then
  legacy_checkout="$(cd "$(expand_tilde "$repo_dir")" && pwd -P)"
fi
if [[ -z "$repo_dir" ]]; then
  repo_dir="${HOME}/workspace/nexus"
  repo_dir="$(expand_tilde "$repo_dir")"
else
  repo_dir="$(expand_tilde "$repo_dir")"
fi

# Local installation is offline maintenance, never a mutation of a live
# checkout. Remote updates use a separately prepared release.
requested_home="$(expand_tilde "${home:-$HOME/.nexus}")"
label="${LAUNCHD_LABEL:-com.nexus.gateway}"
plist="${HOME}/Library/LaunchAgents/${label}.plist"
if [[ "$(uname -s)" == Darwin && -d "$requested_home" && -f "$plist" ]]; then
  existing_home="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$plist" 2>/dev/null || true)"
  if [[ "$existing_home" == "$(cd "$requested_home" && pwd -P)" ]] && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    fail "stop the registered Nexus daemon before local installation"
  fi
fi
if [[ -n "$release_root" ]]; then
  repo_dir="$(cd "$(expand_tilde "$release_root")" && pwd -P)"
  staged_base="$(cd "$requested_home/runtime/releases" && pwd -P)"
  [[ "$(dirname "$repo_dir")" == "$staged_base" ]] || fail "package must be staged under the installation release directory"
  source_revision="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).revision' "$repo_dir/runtime-package.json")"
  node "$repo_dir/scripts/runtime-package.mjs" verify "$repo_dir" "$source_revision" >/dev/null
  [[ -f "$repo_dir/dist/scripts/config-cli.js" ]] || fail "compiled installer config helper is missing"
  [[ -f "$repo_dir/dist/scripts/check-browser-dependency.js" ]] || fail "compiled installer Browser helper is missing"
  [[ -f "$repo_dir/dist/scripts/migrate-context-layout.js" && -f "$repo_dir/dist/scripts/sync-shared-context.js" ]] \
    || fail "compiled installer Context helpers are missing"
else
repo_parent="$(dirname "$repo_dir")"
mkdir -p "$repo_parent"
if [[ -d "$repo_dir" ]]; then
  repo_dir="$(cd "$repo_dir" && pwd -P)"
else
  repo_dir="${repo_parent}/$(basename "$repo_dir")"
fi

if [[ -d "$repo_dir/.git" ]]; then
  echo "Updating repo: $repo_dir" >&2
  git -C "$repo_dir" fetch --all --prune
  if [[ -n "$(git -C "$repo_dir" status --porcelain 2>/dev/null || true)" ]]; then
    fail "repo has local changes; refusing to overwrite: $repo_dir"
  fi
else
  if [[ -e "$repo_dir" && "$(ls -A "$repo_dir" 2>/dev/null || true)" != "" ]]; then
    fail "repo-dir exists and is not empty: $repo_dir"
  fi
  echo "Cloning: $repo_url -> $repo_dir" >&2
  git clone "$repo_url" "$repo_dir"
fi
repo_dir="$(cd "$repo_dir" && pwd -P)"

if git -C "$repo_dir" show-ref --verify --quiet "refs/remotes/origin/$ref"; then
  if git -C "$repo_dir" show-ref --verify --quiet "refs/heads/$ref"; then
    # A clean checkout may still contain local commits. Never reset them.
    git -C "$repo_dir" merge-base --is-ancestor "refs/heads/$ref" "refs/remotes/origin/$ref" ||
      fail "local branch $ref has commits not in origin/$ref; resolve the branch before installing"
    git -C "$repo_dir" checkout "$ref"
    git -C "$repo_dir" merge --ff-only "origin/$ref"
  else
    git -C "$repo_dir" checkout -b "$ref" --track "origin/$ref"
  fi
else
  git -C "$repo_dir" checkout "$ref"
fi
legacy_checkout="$repo_dir"
fi

if [[ -z "$home" ]]; then
  home="${HOME}/.nexus"
fi
home="$(expand_tilde "$home")"
# Activation comes last; a release handoff that would refuse it must stop the
# install before anything in the installation changes.
if [[ -d "$home" ]]; then
  node "$repo_dir/scripts/runtime-release.mjs" check-activation "$home" ||
    fail "the previous release selection is unresolved; start it with nexusctl ensure, or inspect it with nexusctl host recovery-status, then rerun"
fi
mkdir -p -m 700 "$home"
home_abs="$(cd "$home" && pwd -P)"
mkdir -p "${home_abs}/artifacts/generated" "${home_abs}/data" "${home_abs}/.codex" "${home_abs}/bin"

codex_home="${home_abs}/.codex"
nexus_runtime_root="${NEXUS_CONTEXT_HOME:-${home_abs}}"
legacy_claw_link="${codex_home}/skills/claw"

if [[ -L "${legacy_claw_link}" ]]; then
  current_target="$(readlink "${legacy_claw_link}" || true)"
  if [[ "${current_target}" == "${repo_dir}/.codex/skills/claw" ]]; then
    rm -f "${legacy_claw_link}"
  fi
fi

# Detect the backend CLI before creating initial configuration so a fresh config.jsonc enables
# only the backend that is actually installed (not a hard-coded Codex default).
detected_backend_cli=""
for candidate_bin in claude codex opencode agy; do
  if command -v "$candidate_bin" >/dev/null 2>&1; then
    detected_backend_cli="$candidate_bin"
    break
  fi
done
setup_backend=""
case "$detected_backend_cli" in
  codex) setup_backend="codex" ;;
  claude) setup_backend="claude" ;;
  agy) setup_backend="antigravity" ;;
  opencode) setup_backend="opencode" ;;
esac

if [[ -z "$detected_backend_cli" && "$start" == "true" ]]; then
  fail "at least one supported backend CLI (codex, claude, agy, or opencode) is required when --start true"
fi

env_file="${home_abs}/.env"
config_file="${home_abs}/config.jsonc"
if [[ ! -f "$env_file" || ! -f "$config_file" ]]; then
  # setup.mjs creates only the missing files and leaves existing .env / config.jsonc untouched.
  # --backend is accepted only while config.jsonc does not exist yet.
  echo "Creating initial configuration via scripts/setup.mjs (backend: ${setup_backend:-auto})..." >&2
  if [[ ! -f "$config_file" && -n "$setup_backend" ]]; then
    (cd "$repo_dir" && NEXUS_HOME="$home_abs" node "${repo_dir}/scripts/setup.mjs" --backend "$setup_backend") >&2
  else
    (cd "$repo_dir" && NEXUS_HOME="$home_abs" node "${repo_dir}/scripts/setup.mjs") >&2
  fi
fi
[[ -f "$env_file" ]] || fail "setup did not create ${env_file}"
[[ -f "$config_file" ]] || fail "setup did not create ${config_file}"
chmod 600 "$env_file"
chmod 600 "$config_file"

heartbeat_plan_file="${home_abs}/HEARTBEAT.md"
copy_if_missing_from_template "$heartbeat_plan_file" "${repo_dir}/templates/HEARTBEAT.md" "heartbeat plan"

set_env_kv "$env_file" "NEXUS_HOME" "$home_abs"
set_env_kv "$env_file" "NEXUS_CONTEXT_HOME" "${nexus_runtime_root}"
set_env_kv "$env_file" "CODEX_HOME" "${home_abs}/.codex"
set_env_kv "$env_file" "OPENCODE_HOME" "${home_abs}/.config/opencode"
set_env_kv "$env_file" "CLAUDE_HOME" "${home_abs}/.claude"
set_env_kv "$env_file" "CODEX_WORKSPACE_PATH" "${home_abs}/artifacts"
set_env_kv "$env_file" "SQLITE_PATH" "${home_abs}/data/nexus.sqlite3"

# The checkout is a source only. Build the clean revision independently.
source_repo_dir="$repo_dir"
if [[ -z "$release_root" ]]; then
  source_revision="$(git -C "$source_repo_dir" rev-parse HEAD)"
fi
active_repo="$home_abs/runtime/current"
previous_release="-"
if [[ -L "$active_repo" ]]; then
  previous_release="$(cd "$active_repo" && pwd -P)"
elif [[ -e "$active_repo" ]]; then
  fail "invalid active runtime pointer"
fi
if [[ -z "$release_root" ]]; then
  echo "Preparing isolated development release..." >&2
  repo_dir="$(node "$source_repo_dir/scripts/runtime-release.mjs" prepare "$home_abs" "$source_revision" local)"
  [[ -n "$repo_dir" ]] || fail "release preparation returned no directory"
fi
if [[ -n "$release_root" ]]; then
  (cd "$repo_dir" && NEXUS_HOME="$home_abs" node dist/scripts/check-browser-dependency.js "$repo_dir")
else
  (cd "$repo_dir" && NEXUS_HOME="$home_abs" pnpm exec tsx scripts/check-browser-dependency.ts)
fi

(cd "$repo_dir" && node scripts/migrate-secrets-config.mjs --home "$home_abs")
secret_provider="$(cd "$repo_dir" && NEXUS_HOME="$home_abs" node --input-type=module -e 'import {loadSecretSettings} from "./src/config/secret-resolver.mjs"; console.log(loadSecretSettings().provider)')"
if [[ "$secret_provider" == "local" ]]; then
  secret_env_file="${home_abs}/.env.secret"
  if [[ -z "$auth_token" ]]; then
    if [[ -f "$secret_env_file" ]]; then
      auth_token="$(read_env_value "$secret_env_file" "GATEWAY_AUTH_TOKEN")"
    fi
    if [[ -z "$auth_token" ]]; then
      auth_token="$(read_env_value "$env_file" "GATEWAY_AUTH_TOKEN")"
    fi
    if [[ -z "$auth_token" ]]; then
      auth_token="$(gen_token_hex)"
      echo "Generated GATEWAY_AUTH_TOKEN (saved into private secret file)" >&2
    fi
  fi
  (umask 077; touch "$secret_env_file")
  chmod 600 "$secret_env_file"
  set_env_kv "$secret_env_file" "GATEWAY_AUTH_TOKEN" "$auth_token"
  # Remove the old entry only after the private destination has been written.
  legacy_env_tmp="$(mktemp)"
  chmod 600 "$legacy_env_tmp"
  awk '!/^[[:space:]]*(export[[:space:]]+)?GATEWAY_AUTH_TOKEN[[:space:]]*=/' "$env_file" >"$legacy_env_tmp"
  mv "$legacy_env_tmp" "$env_file"
fi
unset auth_token

echo "Validating product config..." >&2
run_install_config validate

if [[ "$start" == "true" ]]; then
  gateway_port="$(run_install_config get server.port)"
  [[ "$gateway_port" =~ ^[0-9]+$ && "$gateway_port" -ge 1 && "$gateway_port" -le 65535 ]] || fail "invalid configured server port"
  label="${LAUNCHD_LABEL:-com.nexus.gateway}"
  plist="${HOME}/Library/LaunchAgents/${label}.plist"
  if [[ -f "$plist" ]]; then
    owned_home="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$plist" 2>/dev/null || true)"
    owned_repo="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:3' "$plist" 2>/dev/null || true)"
    # A verified legacy checkout is migrated below.
    [[ "$owned_home" == "$home_abs" && ( "$owned_repo" == "$active_repo" || ( -n "$legacy_checkout" && "$owned_repo" == "$legacy_checkout" ) ) ]] ||
      fail "launchd service $label belongs to another installation; resolve it before starting"
  elif launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    fail "launchd service $label already exists without the expected plist; resolve it before starting"
  fi
  # A registered daemon must already be stopped, so any listener is foreign.
  if lsof -nP -iTCP:"$gateway_port" -sTCP:LISTEN >/dev/null 2>&1; then
    fail "port $gateway_port is already in use; stop the conflicting service or set server.port before starting"
  fi
fi

# Wrappers of a legacy checkout are owned on first managed activation, or while
# its verified service is still registered.
legacy_root=""
if [[ "$previous_release" == "-" ]]; then
  legacy_root="$legacy_checkout"
elif [[ "$(uname -s)" == Darwin && -n "$legacy_checkout" && -f "$plist" ]]; then
  owned_home="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$plist" 2>/dev/null || true)"
  owned_repo="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:3' "$plist" 2>/dev/null || true)"
  if [[ "$owned_home" == "$home_abs" && "$owned_repo" == "$legacy_checkout" ]]; then
    legacy_root="$legacy_checkout"
  fi
fi

# A CLI wrapper or link conflict must stop the install before anything is changed.
bash "$repo_dir/scripts/install-cli.sh" --check "$home_abs" "$link_local_bin" "$link_common_bin" "$legacy_root"

echo "Migrating user Context sources..." >&2
run_install_context migrate-context-layout

echo "Building effective Context..." >&2
run_install_context sync-shared-context

# Migrate only a verified stopped legacy service.
if [[ "$(uname -s)" == Darwin && -f "$plist" ]]; then
  owned_home="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$plist" 2>/dev/null || true)"
  owned_repo="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:3' "$plist" 2>/dev/null || true)"
  if [[ "$owned_home" == "$home_abs" && -n "$legacy_checkout" && "$owned_repo" == "$legacy_checkout" ]]; then
    launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 && fail "stop the legacy daemon before migration"
    bash "$repo_dir/scripts/setup-launchd-service.sh" uninstall --home "$home_abs" --repo-dir "$legacy_checkout" --label "$label"
  elif [[ "$owned_home" == "$home_abs" && "$owned_repo" != "$active_repo" ]]; then
    fail "existing service uses a different repository; resolve ownership before activation"
  fi
fi
node "$source_repo_dir/scripts/runtime-release.mjs" activate "$home_abs" "$repo_dir" "$source_revision" "$previous_release"
bash "$repo_dir/scripts/install-cli.sh" "$home_abs" "$link_local_bin" "$link_common_bin" "$legacy_root"
wrapper="${home_abs}/bin/nexusctl"

if [[ "$write_shellrc" == "true" ]]; then
  if [[ -z "${HOME:-}" ]]; then
    fail "HOME is not set; cannot update shellrc"
  fi
  rc="$shellrc_path"
  if [[ -z "$rc" ]]; then
    rc="$(detect_shellrc)"
  fi
  rc="$(expand_tilde "$rc")"
  # Prefer ~/.local/bin when we create the symlink; otherwise add $NEXUS_HOME/bin.
  if [[ "$link_local_bin" == "true" ]]; then
    ensure_shellrc_path "$rc" "${HOME}/.local/bin"
  else
    ensure_shellrc_path "$rc" "${home_abs}/bin"
  fi
fi

if [[ -z "$detected_backend_cli" ]]; then
  if [[ "$start" == "true" ]]; then
    fail "at least one supported backend CLI (codex, claude, agy, or opencode) is required when --start true"
  fi
  echo "WARNING: no supported backend CLI (codex, claude, agy, opencode) found. Install one before starting nexus." >&2
fi

if [[ "$start" == "true" ]]; then
  echo "Installing and starting launchd service..." >&2
  NEXUS_HOME="$home_abs" "$wrapper" ensure
  echo "Nexus server is running. Authenticate your chosen backend separately if needed, then run nexusctl pair to connect a phone." >&2
else
  echo "Nexus installed but not started. On macOS, run nexusctl ensure after authenticating your chosen backend." >&2
fi

echo "ok: installed" >&2
echo "{\"status\":\"ok\",\"started\":$start,\"home\":\"$home_abs\",\"repo\":\"$repo_dir\",\"env\":\"$env_file\",\"config\":\"$config_file\",\"wrapper\":\"$home_abs/bin/nexus\",\"controlWrapper\":\"$wrapper\"}"
