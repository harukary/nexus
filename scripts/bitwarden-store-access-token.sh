#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/bitwarden-store-access-token.sh [--service <service>] [--account <account>] [--token-stdin] [--out-file <path>]

Defaults:
  --service nexus.bitwarden-secrets
  --account $HOST_ID or current hostname

If --token-stdin is omitted, the script prompts securely.
If --out-file is provided, the token is also written to that file with mode 600.
EOF
}

service="nexus.bitwarden-secrets"
account="${HOST_ID:-$(scutil --get ComputerName 2>/dev/null || hostname)}"
token=""
token_stdin="false"
out_file=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --service)
      [[ $# -ge 2 ]] || { echo "--service requires a value" >&2; exit 2; }
      service="$2"
      shift 2
      ;;
    --account)
      [[ $# -ge 2 ]] || { echo "--account requires a value" >&2; exit 2; }
      account="$2"
      shift 2
      ;;
    --token-stdin)
      token_stdin="true"
      shift
      ;;
    --out-file)
      [[ $# -ge 2 ]] || { echo "--out-file requires a value" >&2; exit 2; }
      out_file="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ "$token_stdin" == "true" ]]; then
  IFS= read -r token
elif [[ -z "$token" ]]; then
  read -r -s -p "Bitwarden access token: " token
  printf '\n'
fi

if [[ -z "$token" ]]; then
  echo "token is empty" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
printf '%s' "$token" | xcrun swift "${script_dir}/macos-keychain-write.swift" "$service" "$account"
echo "stored access token in macOS Keychain: service=${service} account=${account}"

if [[ -n "$out_file" ]]; then
  case "$out_file" in
    "~") out_file="${HOME}" ;;
    "~"/*) out_file="${HOME}/${out_file#~/}" ;;
  esac
  mkdir -p "$(dirname "$out_file")"
  umask 077
  printf '%s\n' "$token" > "$out_file"
  chmod 600 "$out_file"
  echo "wrote access token file: ${out_file}"
fi
