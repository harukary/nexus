#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/bitwarden-export-access-token.sh [--service <service>] [--account <account>] [--out-file <path>]

Defaults:
  --service nexus.bitwarden-secrets
  --account $HOST_ID or current hostname
  --out-file ~/.nexus/.bitwarden-access-token
EOF
}

service="nexus.bitwarden-secrets"
account="${HOST_ID:-$(scutil --get ComputerName 2>/dev/null || hostname)}"
out_file="${HOME}/.nexus/.bitwarden-access-token"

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

case "$out_file" in
  "~") out_file="${HOME}" ;;
  "~"/*) out_file="${HOME}/${out_file#~/}" ;;
esac

token="$(security find-generic-password -a "$account" -s "$service" -w)"

if [[ -z "$token" ]]; then
  echo "token is empty" >&2
  exit 1
fi

mkdir -p "$(dirname "$out_file")"
umask 077
printf '%s\n' "$token" >"$out_file"
chmod 600 "$out_file"

echo "wrote access token file: ${out_file}"
