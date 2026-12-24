---
name: verify-formal
description: Create, review, maintain, and run Nexus formal verification models for concurrency, durable state, lifecycle, recovery, authorization, and inter-domain invariants. Use for formal verification reviews and changes to implementation or specifications covered by tests/formal/manifest.json; do not replace unit, integration, or native tests.
---

# Nexus formal verification

Read [the verification contract](../../../docs/formal-verification.md) and `tests/formal/manifest.json` before modeling or reviewing.

## Workflow

1. Identify the property, authoritative implementation and environment assumptions. Distinguish a safety invariant from conditional liveness. Bound the model explicitly; keep independent domains separate.
2. Map each transition and guard to production code and written contracts. Include crash/restart, delayed acknowledgments, competing actors, obsolete identities and generations where relevant. Do not invent guarantees from an external backend.
3. Write or update a TLA+ model and bounded TLC configuration under `tests/formal/<model-id>/`. Add a negative control that violates an explicitly named property; syntax errors or tool failures do not count. Separate documented known violations and proposed designs from current passing behavior.
4. Review the source mapping against the actual working tree, including changes since the last review. Update manifest sources, mapping, assumptions and cases as needed.
5. After mapping review, run `pnpm verify:formal --model <model-id> --record-sync`. The command checks cases before recording the reviewed source/model fingerprint. Never clear STALE without reviewing the relevant implementation and specification changes.
6. Run `pnpm verify:formal --check-sync` and `pnpm verify:formal --gate`. Investigate known violations with `pnpm verify:formal --model <model-id>`; they are not passing results. Retain counterexample evidence in the issue and reproduce it at real implementation boundaries when feasible.
7. Report property, bounds, assumptions, actual state exploration, counterexample, reproduction status and remaining gaps. A passing bounded model is not a proof of arbitrary production execution.

Use `nexus-development` for issue and commit workflow. Keep generated TLC logs, traces and downloaded jars out of source control. Do not add Java or TLC to the runtime installation.
