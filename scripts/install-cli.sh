#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "install.sh: $*" >&2
  exit 1
}

# Install only CLI entry points, without provisioning or restarting the host.
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# --check reports wrapper and link conflicts and writes nothing.
check_only=false
if [[ "${1:-}" == --check ]]; then check_only=true; shift; fi
home_abs="${1:?absolute installation home required}"
link_local_bin="${2:-false}"
link_common_bin="${3:-false}"
migrate_from="${4:-}"
[[ "$home_abs" == /* && -d "$home_abs/bin" ]] || fail "Expected an existing installation bin directory"

sq() {
  # shell-escape as a single-quoted literal (bash 3.2 compatible)
  if [[ "$1" == *"'"* ]]; then
    printf '%q' "$1"
  else
    printf "'%s'" "$1"
  fi
}

ensure_symlink() {
  local link_path="$1"
  local target_path="$2"

  local dir
  dir="$(dirname "$link_path")"

  if [[ -e "$link_path" || -L "$link_path" ]]; then
    if [[ -L "$link_path" ]]; then
      local current_target
      current_target="$(readlink "$link_path" || true)"
      if [[ "$current_target" != "$target_path" ]]; then
        fail "symlink already exists but points elsewhere: ${link_path} -> ${current_target} (expected: ${target_path})"
      fi
      return 0
    fi
    fail "path already exists and is not a symlink: ${link_path}"
  fi

  [[ "$check_only" == false ]] || return 0
  mkdir -p "$dir"
  ln -s "$target_path" "$link_path"
}

path_contains_dir() {
  local needle="$1"
  case ":${PATH:-}:" in
    *":${needle}:"*) return 0 ;;
    *) return 1 ;;
  esac
}

find_common_path_bin() {
  local candidate
  for candidate in /opt/homebrew/bin /usr/local/bin; do
    [[ -d "$candidate" ]] || continue
    [[ -w "$candidate" ]] || continue
    path_contains_dir "$candidate" || continue
    printf '%s' "$candidate"
    return 0
  done
  return 1
}

# Updates retain existing installation-owned link locations. Do not discover
# a new PATH directory or claim unrelated executables during an update.
owns_link_dir() {
  local dir="$1"
  [[ -L "$dir/nexus" && "$(readlink "$dir/nexus")" == "$home_abs/bin/nexus" ]] ||
    [[ -L "$dir/nexusctl" && "$(readlink "$dir/nexusctl")" == "$home_abs/bin/nexusctl" ]]
}
if [[ "$link_local_bin" == preserve ]]; then
  link_local_bin=false
  if [[ -n "${HOME:-}" ]] && owns_link_dir "$HOME/.local/bin"; then
    link_local_bin=true
  fi
fi
preserved_common_bins=()
if [[ "$link_common_bin" == preserve ]]; then
  link_common_bin=false
  for dir in /opt/homebrew/bin /usr/local/bin; do
    if owns_link_dir "$dir"; then preserved_common_bins+=("$dir"); fi
  done
fi

home_q="$(sq "$home_abs")"
# A managed installation has one stable pointer. Each CLI invocation resolves
# its physical release root before loading any scripts from that release.
active_repo="$home_abs/runtime/current"
# A preflight from a release inside this installation precedes its activation,
# so validate against the pointer it will use, not the one still selected.
if [[ -L "$active_repo" && "$(cd "$active_repo" && pwd -P)" == "$repo_dir" ]] ||
  [[ "$check_only" == true && "$(dirname "$repo_dir")" -ef "$home_abs/runtime/releases" ]]; then
  repo_q="$(sq "$active_repo")"
else
  repo_q="$(sq "$repo_dir")"
fi
render_cli_wrapper() {
  local name="$1" selected_repo_q="$2"
  cat <<EOF
#!/usr/bin/env bash
set -euo pipefail
# The managed launcher supplies both coordinates. A login shell may select
# this wrapper from another installation, but must not redirect its calls.
default_home=$home_q
default_repo=$selected_repo_q
if [[ -n "\${NEXUS_REPO_ROOT:-}" ]]; then
  if [[ "\${NEXUS_HOME:-}" != /* || "\$NEXUS_REPO_ROOT" != /* || ! -d "\$NEXUS_HOME" || ! -x "\$NEXUS_REPO_ROOT/bin/$name" || "\$NEXUS_REPO_ROOT/bin/$name" -ef "\$0" ]]; then
    echo "Invalid managed Nexus installation coordinates" >&2
    exit 2
  fi
  # Managed release roots are installation-owned. Reject a cross-home pair.
  physical_home="\$(cd -- "\$NEXUS_HOME" && pwd -P)"
  physical_repo="\$(cd -- "\$NEXUS_REPO_ROOT" && pwd -P)"
  case "\$physical_repo" in
    */runtime/releases/*)
      if [[ "\$(dirname -- "\$physical_repo")" != "\$physical_home/runtime/releases" ]]; then
        echo "Managed Nexus release belongs to another installation" >&2
        exit 2
      fi
      ;;
  esac
  REPO_DIR="\$physical_repo"
else
  if [[ -n "\${NEXUS_HOME:-}" && "\$NEXUS_HOME" != "\$default_home" ]]; then
    echo "Nexus installation mismatch; use the selected installation CLI or supply both managed coordinates" >&2
    exit 2
  fi
  NEXUS_HOME="\$default_home"
  REPO_DIR="\$default_repo"
fi
export NEXUS_HOME
exec "\${REPO_DIR}/bin/$name" "\$@"
EOF
}

# Reads only. Accept an absent wrapper, the exact current bytes, or exact legacy
# bytes, including the supported migration from a development checkout to the
# stable release pointer.
validate_wrapper() {
  local name="$1" wrapper="$home_abs/bin/$1" old_repo_q
  [[ -x "$repo_dir/bin/$name" ]] || fail "missing executable: $name"
  if [[ -L "$wrapper" || ( -e "$wrapper" && ! -f "$wrapper" ) ]]; then fail "invalid wrapper: $wrapper"; fi
  [[ -f "$wrapper" ]] || return 0
  if cmp -s <(render_cli_wrapper "$name" "$repo_q") "$wrapper"; then return 0; fi
  local legacy_repos=("$repo_q")
  if [[ -n "$migrate_from" && "$repo_q" == "$(sq "$active_repo")" ]]; then
    legacy_repos+=("$(sq "$migrate_from")")
  fi
  for old_repo_q in "${legacy_repos[@]}"; do
    if cmp -s - "$wrapper" <<EOF
#!/usr/bin/env bash
set -euo pipefail
NEXUS_HOME=$home_q
REPO_DIR=$old_repo_q
export NEXUS_HOME
exec "\${REPO_DIR}/bin/$name" "\$@"
EOF
    then return 0; fi
    if cmp -s <(render_cli_wrapper "$name" "$old_repo_q") "$wrapper"; then return 0; fi
  done
  fail "wrapper already exists and differs: $wrapper"
}

if [[ "$link_local_bin" == "true" && -z "${HOME:-}" ]]; then
  fail "HOME is not set; cannot create ~/.local/bin symlink"
fi
# Validate both before either is written.
for name in nexus nexusctl; do
  validate_wrapper "$name"
done

if [[ "$check_only" == true ]]; then
  for name in nexus nexusctl; do
    if [[ "$link_local_bin" == "true" ]]; then
      ensure_symlink "${HOME}/.local/bin/$name" "$home_abs/bin/$name"
    fi
    if [[ "$link_common_bin" == "true" ]] && common_bin_dir="$(find_common_path_bin)"; then
      ensure_symlink "$common_bin_dir/$name" "$home_abs/bin/$name"
    fi
    for dir in "${preserved_common_bins[@]+"${preserved_common_bins[@]}"}"; do
      ensure_symlink "$dir/$name" "$home_abs/bin/$name"
    done
  done
  exit 0
fi

for name in nexus nexusctl; do
  wrapper="${home_abs}/bin/$name"
  # A validated wrapper is current or an owned legacy form; rewrite the latter.
  if [[ ! -x "$wrapper" ]] || ! cmp -s <(render_cli_wrapper "$name" "$repo_q") "$wrapper"; then
    tmp_wrapper="$(mktemp "$home_abs/bin/.cli.XXXXXX")"
    render_cli_wrapper "$name" "$repo_q" >"$tmp_wrapper"
    chmod 700 "$tmp_wrapper"
    mv "$tmp_wrapper" "$wrapper"
  fi

  if [[ "$link_local_bin" == "true" ]]; then
    ensure_symlink "${HOME}/.local/bin/$name" "$wrapper"
  fi

  # Bash 3.2 treats an empty array as unset under nounset.
  for dir in "${preserved_common_bins[@]+"${preserved_common_bins[@]}"}"; do
    ensure_symlink "$dir/$name" "$wrapper"
  done

  common_bin_link=""
  if [[ "$link_common_bin" == "true" ]]; then
    common_bin_dir="$(find_common_path_bin || true)"
    if [[ -n "$common_bin_dir" ]]; then
      common_bin_link="${common_bin_dir}/$name"
      ensure_symlink "$common_bin_link" "$wrapper"
      resolved_common="$(PATH="${common_bin_dir}:/usr/bin:/bin" command -v "$name" || true)"
      if [[ "$resolved_common" != "$common_bin_link" ]]; then
        fail "common PATH $name link is not resolvable: expected ${common_bin_link}, got ${resolved_common:-<none>}"
      fi
    else
      echo "WARNING: no writable common PATH bin found; non-interactive shells may need ~/.local/bin added to PATH." >&2
    fi
  fi

done
