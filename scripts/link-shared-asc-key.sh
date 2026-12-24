#!/usr/bin/env bash
set -euo pipefail

nexus_home="${NEXUS_HOME:-$HOME/.nexus}"

usage() {
  cat <<'EOF'
Usage:
  scripts/link-shared-asc-key.sh \
    --key-id <KEY_ID> \
    --target-root <path> \
    [--link-api-json] \
    [--shared-root <path>]

Links repo-local ASC files to NEXUS_HOME-managed shared storage.
EOF
}

key_id=""
target_root=""
shared_root=""
link_api_json="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --key-id) key_id="$2"; shift 2 ;;
    --target-root) target_root="$2"; shift 2 ;;
    --shared-root) shared_root="$2"; shift 2 ;;
    --link-api-json) link_api_json="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$key_id" || -z "$target_root" ]]; then
  usage >&2
  exit 2
fi

if [[ -n "$shared_root" ]]; then
  shared_root_abs="$(cd -- "$(dirname -- "$shared_root")" && pwd)/$(basename -- "$shared_root")"
else
  shared_root_abs="${nexus_home}/artifacts/secrets/appstoreconnect/api-keys/${key_id}"
fi
target_root_abs="$(cd -- "$(dirname -- "$target_root")" && pwd)/$(basename -- "$target_root")"

shared_p8="${shared_root_abs}/AuthKey_${key_id}.p8"
shared_api_json="${shared_root_abs}/api-key.json"
target_p8="${target_root_abs}/AuthKey_${key_id}.p8"
target_api_json="${target_root_abs}/api-key.json"

if [[ ! -f "$shared_p8" ]]; then
  echo "shared ASC key not found: ${shared_p8}" >&2
  exit 3
fi

mkdir -p "$target_root_abs"
ln -sfn "$shared_p8" "$target_p8"

if [[ "$link_api_json" == "true" ]]; then
  if [[ ! -f "$shared_api_json" ]]; then
    echo "shared ASC api-key.json not found: ${shared_api_json}" >&2
    exit 3
  fi
  ln -sfn "$shared_api_json" "$target_api_json"
fi

printf 'linked shared ASC key %s into %s\n' "$key_id" "$target_root_abs"
