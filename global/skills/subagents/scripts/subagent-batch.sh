#!/usr/bin/env bash
set -uo pipefail

usage() {
  cat <<'USAGE'
Usage:
  subagent-batch.sh --jobs <jobs.tsv> [--max-parallel <N>] [--output-dir <dir>] [--poll-sec <sec>]

jobs.tsv columns (tab separated):
  name<TAB>cwd<TAB>model<TAB>reasoning_effort<TAB>sandbox<TAB>prompt_file
  legacy: name<TAB>cwd<TAB>model<TAB>sandbox<TAB>prompt_file

The script is intended to run inside one outer `nexus task run`.
Each inner worker uses `nexus subagent run --no-thread`, so only the outer task sends lifecycle notifications.
USAGE
}

JOBS_FILE=""
MAX_PARALLEL=4
POLL_SEC=1
OUTPUT_DIR="${PWD}/generated/subagent-batches/$(date +%Y%m%d-%H%M%S)"
NEXUS_BIN="${NEXUS_BIN:-nexus}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --jobs) JOBS_FILE="${2:-}"; shift 2 ;;
    --max-parallel) MAX_PARALLEL="${2:-}"; shift 2 ;;
    --output-dir) OUTPUT_DIR="${2:-}"; shift 2 ;;
    --poll-sec) POLL_SEC="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$JOBS_FILE" || ! -f "$JOBS_FILE" ]]; then
  echo "jobs file is required and must exist: $JOBS_FILE" >&2
  exit 2
fi
if ! [[ "$MAX_PARALLEL" =~ ^[1-9][0-9]*$ ]] || (( MAX_PARALLEL > 32 )); then
  echo "--max-parallel must be an integer from 1 to 32" >&2
  exit 2
fi
if ! [[ "$POLL_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "--poll-sec must be a positive integer" >&2
  exit 2
fi

mkdir -p "$OUTPUT_DIR/logs" "$OUTPUT_DIR/results"
SUMMARY_TSV="$OUTPUT_DIR/summary.tsv"
SUMMARY_JSON="$OUTPUT_DIR/summary.json"

names=()
cwds=()
models=()
reasoning_efforts=()
sandboxes=()
prompts=()
logs=()
results=()
pids=()
states=()
exit_codes=()
started=()
finished=()

sanitize() { printf '%s' "$1" | tr -cs 'A-Za-z0-9._-' '_'; }

while IFS= read -r row; do
  [[ -z "${row// }" ]] && continue
  [[ "${row:0:1}" == "#" ]] && continue
  IFS=$'\t' read -r -a fields <<< "$row"
  if (( ${#fields[@]} == 5 )); then
    name="${fields[0]}"
    cwd="${fields[1]}"
    model="${fields[2]}"
    reasoning_effort=""
    sandbox="${fields[3]}"
    prompt="${fields[4]}"
  elif (( ${#fields[@]} == 6 )); then
    name="${fields[0]}"
    cwd="${fields[1]}"
    model="${fields[2]}"
    reasoning_effort="${fields[3]}"
    sandbox="${fields[4]}"
    prompt="${fields[5]}"
  else
    echo "invalid jobs.tsv row: expected 5 legacy columns or 6 columns" >&2
    exit 2
  fi
  if [[ -z "${name:-}" || -z "${cwd:-}" || -z "${model:-}" || -z "${sandbox:-}" || -z "${prompt:-}" ]]; then
    echo "invalid jobs.tsv row for '$name'" >&2
    exit 2
  fi
  if [[ ! -d "$cwd" ]]; then echo "cwd not found for '$name': $cwd" >&2; exit 2; fi
  if [[ ! -f "$prompt" ]]; then echo "prompt not found for '$name': $prompt" >&2; exit 2; fi
  if [[ -n "$reasoning_effort" ]]; then
    case "$reasoning_effort" in none|minimal|low|medium|high|xhigh|max|ultra) ;; *) echo "invalid reasoning effort for '$name': $reasoning_effort" >&2; exit 2 ;; esac
  fi
  case "$sandbox" in read-only|workspace-write|danger-full-access) ;; *) echo "invalid sandbox for '$name': $sandbox" >&2; exit 2 ;; esac
  names+=("$name")
  cwds+=("$cwd")
  models+=("$model")
  reasoning_efforts+=("$reasoning_effort")
  sandboxes+=("$sandbox")
  prompts+=("$prompt")
  safe=$(sanitize "$name")
  logs+=("$OUTPUT_DIR/logs/${safe}.log")
  results+=("$OUTPUT_DIR/results/${safe}.out")
  pids+=(0)
  states+=(pending)
  exit_codes+=("")
  started+=("")
  finished+=("")
done < "$JOBS_FILE"

TOTAL=${#names[@]}
if (( TOTAL == 0 )); then echo "no jobs found" >&2; exit 2; fi

# Validate the complete plan before launching even the first worker.
python3 "$(dirname "${BASH_SOURCE[0]}")/check-output-paths.py" \
  "$SUMMARY_TSV" "$SUMMARY_JSON" "${logs[@]}" "${results[@]}" || exit 2

launch() {
  local i="$1" log result
  log="${logs[$i]}"
  result="${results[$i]}"
  (
    cmd=(
      "$NEXUS_BIN" subagent run
      --no-thread
      --cwd "${cwds[$i]}"
      --model "${models[$i]}"
    )
    if [[ -n "${reasoning_efforts[$i]}" ]]; then
      cmd+=(--reasoning-effort "${reasoning_efforts[$i]}")
    fi
    cmd+=(
      --sandbox "${sandboxes[$i]}"
      --prompt-file "${prompts[$i]}"
    )
    "${cmd[@]}" >"$result" 2>"$log"
  ) &
  pids[$i]=$!
  states[$i]=running
  started[$i]=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf 'started\t%s\tpid=%s\tmodel=%s\treasoning_effort=%s\tsandbox=%s\n' "${names[$i]}" "${pids[$i]}" "${models[$i]}" "${reasoning_efforts[$i]}" "${sandboxes[$i]}"
}

stop_children() {
  local i
  for i in "${!pids[@]}"; do
    if [[ "${states[$i]}" == running ]] && kill -0 "${pids[$i]}" 2>/dev/null; then
      kill "${pids[$i]}" 2>/dev/null || true
    fi
  done
}
trap 'stop_children; exit 130' INT TERM

next=0
running=0
done_count=0

while (( done_count < TOTAL )); do
  while (( running < MAX_PARALLEL && next < TOTAL )); do
    launch "$next"
    next=$((next + 1))
    running=$((running + 1))
  done

  for i in "${!pids[@]}"; do
    [[ "${states[$i]}" == running ]] || continue
    if ! kill -0 "${pids[$i]}" 2>/dev/null; then
      if wait "${pids[$i]}"; then rc=0; else rc=$?; fi
      exit_codes[$i]="$rc"
      states[$i]=done
      finished[$i]=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      running=$((running - 1))
      done_count=$((done_count + 1))
      printf 'finished\t%s\texit=%s\tprogress=%s/%s\n' "${names[$i]}" "$rc" "$done_count" "$TOTAL"
    fi
  done

  (( done_count < TOTAL )) && sleep "$POLL_SEC"
done

{
  printf 'name\tcwd\tmodel\treasoning_effort\tsandbox\tprompt_file\tstate\texit_code\tstarted_at\tfinished_at\tresult_file\tlog_file\n'
  for i in "${!names[@]}"; do
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "${names[$i]}" "${cwds[$i]}" "${models[$i]}" "${reasoning_efforts[$i]}" "${sandboxes[$i]}" "${prompts[$i]}" \
      "${states[$i]}" "${exit_codes[$i]}" "${started[$i]}" "${finished[$i]}" \
      "${results[$i]}" "${logs[$i]}"
  done
} > "$SUMMARY_TSV"

python3 - "$SUMMARY_TSV" "$SUMMARY_JSON" <<'PY'
import csv, json, sys
source, target = sys.argv[1:]
with open(source, newline='', encoding='utf-8') as f:
    rows = list(csv.DictReader(f, delimiter='\t'))
for row in rows:
    row['exit_code'] = int(row['exit_code'])
summary = {
    'total': len(rows),
    'succeeded': sum(r['exit_code'] == 0 for r in rows),
    'failed': sum(r['exit_code'] != 0 for r in rows),
    'fallbacks': 0,
    'jobs': rows,
}
with open(target, 'w', encoding='utf-8') as f:
    json.dump(summary, f, ensure_ascii=False, indent=2)
print(json.dumps(summary, ensure_ascii=False))
PY

failed=0
for rc in "${exit_codes[@]}"; do (( rc == 0 )) || failed=$((failed + 1)); done
printf 'summary_json=%s\n' "$SUMMARY_JSON"
(( failed == 0 )) || exit 1
