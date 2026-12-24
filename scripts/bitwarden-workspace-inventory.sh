#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/bitwarden-workspace-inventory.sh [--workspace <path>] [--repos <comma-separated>] [--format text|json]

Scans .env* files under selected repositories and prints key names only.
Values are never emitted.
EOF
}

workspace_root=""
repos_csv=""
format="text"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace) workspace_root="$2"; shift 2 ;;
    --repos) repos_csv="$2"; shift 2 ;;
    --format) format="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ "$format" != "text" && "$format" != "json" ]]; then
  echo "format must be text or json" >&2
  exit 2
fi
if [[ -z "$workspace_root" || -z "$repos_csv" ]]; then
  echo "--workspace and --repos are required" >&2
  usage >&2
  exit 2
fi

IFS=',' read -r -a repos <<<"$repos_csv"

find_env_files() {
  local repo_root="$1"
  find "$repo_root" \
    \( -path '*/node_modules/*' -o -path '*/.next/*' -o -path '*/dist/*' -o -path '*/build/*' -o -path '*/generated/*' -o -path '*/.git/*' -o -path '*/reference/*' -o -path '*/references/*' -o -path '*/.dev/*' -o -path '*/.codex/.tmp/*' \) -prune -o \
    -type f -name '.env*' -print
}

classify_key() {
  local key="$1"
  case "$key" in
    EXPO_PUBLIC_*|NEXT_PUBLIC_*|PUBLIC_*|VITE_*|SITE_URL|APP_ENV|APP_VERSION|GATEWAY_HOST|GATEWAY_PORT|KNOWN_HOST_IDS|DEFAULT_HOST_ID|HOST_ID)
      printf 'public_or_nonsecret\n'
      ;;
    DOTENV_*|*_PUBLIC_KEY*|*_ANON_KEY|*_PUBLISHABLE_KEY|*_PROJECT_URL|*_PROJECT_REF|*_BUNDLE_ID_*|*_ENTITLEMENT_ID|*_DSN|*_FROM_EMAIL)
      printf 'review\n'
      ;;
    *)
      printf 'candidate_secret\n'
      ;;
  esac
}

emit_text() {
  local repo="$1"
  local env_file="$2"
  local rel_file="${env_file#${workspace_root}/}"
  while IFS= read -r line; do
    [[ "$line" =~ ^[A-Z0-9_]+= ]] || continue
    local key="${line%%=*}"
    printf '%s\t%s\t%s\t%s\n' "$repo" "$rel_file" "$(classify_key "$key")" "$key"
  done <"$env_file"
}

emit_json() {
  local first_repo="true"
  printf '{\n'
  for repo in "${repos[@]}"; do
    local repo_root="${workspace_root}/${repo}"
    [[ -d "$repo_root" ]] || continue
    [[ "$first_repo" == "true" ]] || printf ',\n'
    first_repo="false"
    printf '  "%s": [\n' "$repo"
    local first_item="true"
    while IFS= read -r env_file; do
      local rel_file="${env_file#${workspace_root}/}"
      while IFS= read -r line; do
        [[ "$line" =~ ^[A-Z0-9_]+= ]] || continue
        local key="${line%%=*}"
        [[ "$first_item" == "true" ]] || printf ',\n'
        first_item="false"
        printf '    {"file":"%s","class":"%s","key":"%s"}' "$rel_file" "$(classify_key "$key")" "$key"
      done <"$env_file"
    done < <(find_env_files "$repo_root" | sort)
    printf '\n  ]'
  done
  printf '\n}\n'
}

if [[ "$format" == "json" ]]; then
  emit_json
  exit 0
fi

printf 'repo\tfile\tclass\tkey\n'
for repo in "${repos[@]}"; do
  repo_root="${workspace_root}/${repo}"
  [[ -d "$repo_root" ]] || continue
  while IFS= read -r env_file; do
    emit_text "$repo" "$env_file"
  done < <(find_env_files "$repo_root" | sort)
done
