#!/usr/bin/env bash
set -euo pipefail
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
home="${NEXUS_HOME:-$HOME/.nexus}"
project=""
account=""
exec_path="bws"
token_file=""
force=false
usage() {
  echo "Usage: scripts/bitwarden-configure-host.sh --project-id ID (--account ACCOUNT | --token-file PATH) [--home PATH] [--exec PATH] [--force]"
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --home) home="$2"; shift 2 ;;
    --project-id) project="$2"; shift 2 ;;
    --account) account="$2"; shift 2 ;;
    --exec) exec_path="$2"; shift 2 ;;
    --token-file) token_file="$2"; shift 2 ;;
    --force) force=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if [[ -z "$project" || ( -z "$account" && -z "$token_file" ) || ( -n "$account" && -n "$token_file" ) ]]; then
  usage >&2; exit 2
fi
export NEXUS_HOME="$home"
cd "$repo_dir"
provider="$(pnpm exec tsx scripts/config-cli.ts get secrets)"
if [[ "$force" != true && "$(printf '%s' "$provider" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>console.log(JSON.parse(s).provider))')" == bitwarden ]]; then
  echo "Refusing to overwrite configured Bitwarden provider (use --force)" >&2
  exit 2
fi
settings="$(node -e 'const [projectId, executable, account, file]=process.argv.slice(1);console.log(JSON.stringify({provider:"bitwarden",projectId,executable,accessToken:file?{source:"file",path:file}:{source:"keychain",account}}))' "$project" "$exec_path" "$account" "$token_file")"
exec pnpm exec tsx scripts/config-cli.ts set secrets "$settings"
