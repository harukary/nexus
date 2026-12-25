---
name: nexus-development
description: Execute and track substantive Nexus repository development (bug fixes, features, performance, refactors, review follow-ups). Maintain coherent commit-sized GitHub Issues with self-contained bodies rather than opening Issues for subtasks or trivial housekeeping.
---

# Nexus development

Treat GitHub Issues as the durable record of substantive work, Git commits as its implementation, and `main` as the direct integration branch (pull requests are optional unless isolation or policy requires one).

## Start & Issue unit

- Inspect `AGENTS.md`, current branch/HEAD/upstream, working-tree changes, and open Issues (`gh issue list`) before editing; preserve unrelated concurrent work.
- Reuse a relevant open Issue or open one coherent, commit-sized Issue (group related fixes together; do not open separate Issues for subtasks or trivial housekeeping). Keep the Issue body self-contained and free of secrets, private paths, or user data:

```markdown
## Problem
Observed problem, context, and supporting evidence.

## Goal
Desired behavior and concrete completion criteria.

## Approach
Chosen design, implementation, and relevant trade-offs.

## Results
Actual outcome, tests/measurements, commit links, and any remaining limits or delivery status.
```

## Labels & status

- Label each Issue with its kind (`bug`, `enhancement`, `documentation`) and the affected `area:mobile`, `area:desktop` or `area:daemon`.
- Track status in the maintainer's GitHub Project, not with labels: `Todo`, `In progress` (including uncommitted work), `Verify` (integrated, waiting for device, daemon or release checks), `Done` (Issue closed). Update it whenever the state changes. If the Project cannot be accessed, say so instead of substituting labels.
- Maintainers integrate directly. A pull request is an option when CI should pass first, such as for migrations, authentication, permissions, sandboxing or public API changes; CI does not run on direct pushes.

## Implement, verify & integrate

1. Implement the smallest coherent change satisfying the Goal, then run required checks (`pnpm lint`, affected Vitest suites, `pnpm build`, and `pnpm context:audit:public`). For modeled state/lifecycle contracts, follow [verify-formal](../verify-formal/SKILL.md), review affected source/model mappings and run `pnpm verify:formal --check-sync` and `pnpm verify:formal --gate`.
2. Stage only intended files, commit with a short subject referencing the Issue (e.g., `fix(providers): guard unset permissions (#39)`), and push verified commits to `main` without force-pushing or overwriting concurrent work.
3. Update the complete Issue body so `Approach` and `Results` reflect the final shipped work and commit URLs; close as completed only when all acceptance criteria are met (keep open if live daemon update, Context publication, store release, or device verification is part of the Goal and still pending).
