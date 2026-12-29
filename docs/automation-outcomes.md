# Offline automation outcomes

Run from the Nexus repository with the installed dependencies and a standalone SQLite fixture or offline snapshot using the current schema.

```sh
node --import tsx scripts/analysis/automation-outcomes.mjs \
  --snapshot /tmp/automation-fixture.sqlite \
  --workspace workspace-id \
  --project project-id
```

Optional `--from` and `--to` take ISO timestamps with an explicit zone. They filter the run start time with an inclusive start and exclusive end. The default covers the entire snapshot. Cohorts use the known definition revision and only accumulate direct, priced groups. They reference shared groups by ID. Sum those once across the entire report. Runs with missing revisions remain in the individual list.

Supply repeatable `--project` flags with exact project IDs. Scope comes from the run's recorded project. Add `--project @unassigned` explicitly to include rows with a null project, which is common for Bot inbox runs and runs skipped before dispatch. Thread destinations marked as Bot-owned are excluded. To include Bot-targeted runs, also pass repeatable `--bot-run exact-run-id` flags. Each ID must match the workspace and project scope. A missing ID and an ID outside scope produce the same result.

Point the command at a trusted, detached copy exported with committed data already consolidated into the main file. The tool opens it read-only and rejects the standard runtime database filename, leaf symlinks, hard links and SQLite sidecars. The operator must ensure that the file is detached, particularly for installations with custom database names. The tool performs no runtime discovery or migration. The JSON report includes scoped Automation run IDs and omits job names, Bot and Thread identifiers, prompts, notices, bodies, payloads, paths and errors from the database.

## Reading the report

- `schedulerState`, `wakeState`, `receiptState` and `nativeState` show separate evidence. A Bot scheduler acceptance means inbox handoff. Home delivery uses the exact wake send receipt and native identity. A matching completed turn or succeeded task establishes completion. Skips and cancelled wakes record no action. Missing links and uncertain evidence are visible separately from confirmed failure. Delay fields use recorded timestamps in milliseconds and remain null when an endpoint is missing or the ordering is invalid.
- A comparable predecessor shares the recorded project, job, known definition revision, trigger mode, target kind and action kind. Compare its outcome and delays with the current run. Missing definition revisions leave the comparison unset.
- Each linked native turn has at most one usage group. Multiple scoped runs may reference that group. A Home batch with wakes outside the selected scope is marked partial and its usage is withheld. Other receipts on the turn, steering and additional run links also constrain attribution. Coverage is limited to the records retained in the snapshot. Missing ledger rows and context-only usage have no token cost estimate. Estimates use the checked-in public API rate table. Actual billing is unknown. Usage rows that explicitly flag uncertainty are unpriced.
- Requested model and effort come from native turn request fields. Observed model comes from the projected context model and observed effort requires a recorded step observation. The usage ledger model can incorporate request defaults and is used for pricing only. Unknown values are null. Bot execution profiles are omitted from inspection and represented as null fields.

## Optional annotations

Pass `--annotations /tmp/outcomes.json` with an array keyed by exact scoped run ID. Each item may specify `outcome` as `changed`, `action`, `decision` or `intentional_silence` and any of the following boolean fields.

```json
[
  {
    "runId": "fixture-run",
    "outcome": "action",
    "manualOverrideRequested": true,
    "independentWork": true,
    "artifactProduced": true,
    "needsHistory": false
  }
]
```

Use evidence reviewed independently of the report to annotate the outcome, any explicit operator request for a manual override, whether the work can proceed independently, whether it produced a usable artifact and whether it required conversation history. Omitted fields remain unknown. The report counts explicit override requests and annotation coverage among manual, non-Bot agent runs. The separate manual count includes all manually started runs. Delegation assessment uses independence and history requirements, with artifact evidence beside the assessment. It does not use turn counts. Annotations do not change Automation or Bot behavior.
