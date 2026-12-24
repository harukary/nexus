# Goal Wave Orchestration

Do not mix goal mode (the main agent serially owns planning, integration, and changes, and redesigns the wave at each notification boundary) with cron mode (independent lanes run autonomously), and do not let them write competing changes to the same backlog.

## Individual versus batch starts
- **Individual `nexus subagent run`**: heavy or long work, where one completion changes the next plan, methods or risks differ, or code changes or large artifacts are involved. End the turn after acceptance and review each notification in turn.
- **Batch `subagent-batch.sh` (outer `nexus task run` + inner `--no-thread`)**: short, homogeneous, independent read-only investigations or comparisons to be reported in one aggregated notification (output file name collisions are checked before start, and any single failure exits non-zero). Settle an unknown contract with one representative run first, then batch the rest.

```bash
nexus task run --cwd /abs/repo --goal-role wave-audit \
  -- <subagents-skill-dir>/scripts/subagent-batch.sh \
     --jobs /abs/wave/jobs.tsv --max-parallel 6 --output-dir /abs/wave/results
```

`jobs.tsv` format (absolute paths recommended; a 5-column form is allowed when reasoning effort is not needed):
```text
name<TAB>cwd<TAB>model<TAB>reasoning_effort<TAB>sandbox<TAB>prompt_file
```

## Model compatibility smoke gate

For a model used for the first time, right after a Codex CLI update, or after an `unsupported_parameter` error, always pass `nexus subagent doctor --model <backend:model> --smoke --cwd /abs/repo` once before a parallel wave (`resolve` only checks the format). Do not substitute another model on failure without permission.
