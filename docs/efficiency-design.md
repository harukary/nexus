# Efficiency controls

## Goal continuation

Nexus goals use account quota, not a token budget. Codex continuations require a successful quota read, remaining usage above the configured threshold (10% by default), and a future saved reset deadline. The earliest reset deadline of the initial primary/secondary windows is persisted with the quota bucket. Every continuation entry shares this guard. Running turns are never interrupted. A stopped goal needs explicit resume, which clears the old boundary. Antigravity uses the official CLI quota groups with the same threshold and reset-boundary contract, excluding disabled windows and allowing unset reset times for unused windows. Claude Code and OpenCode do not implement this guard.

Historical migration files and Codex's native thread-goal API are separate from the removed nexus goal field.

## Retrieval

`nexus recall import` reconciles conversation sources by content hash. It still reads source rows to detect edits/deletions, but writes only changed sources. Japanese segmentation is shared by indexing and literal search. The first import upgrades existing indexes. Chunk IDs are namespaced by source database, workspace and message row.

`recall context --chunk-id <id> --before 2 --after 2` retrieves bounded adjacent evidence. Search filters include since/until, role, provider, source-kind, project, state and kind. `recall annotate` explicitly records decisions, constraints and supersession; no model classifies historical claims automatically. Unannotated evidence is not assumed current. Annotations are not authoritative source records.

Structured handoffs use `templates/task-handoff.json` and `pnpm handoff:validate <file>`: objective, source revision, decisions with evidence, constraints, completed artifacts, remaining work, jobs and blockers. Validation proves schema and local artifact existence, not historical correctness or runtime deployment.

## Observation and discovery

Browser observation options and postconditions are documented in [the Browser Skill](../global/skills/browser/SKILL.md) and its [workflow and recovery reference](../global/skills/browser/references/workflows-and-recovery.md). Differential snapshots are view-specific, not a complete-page change feed.

Skill lists include canonical paths, revision, cacheHit and runtimeReloaded. The per-cwd cache is bounded to 32 entries and 60 seconds; source revisions invalidate it. `forceReload` still follows the publish gate. Backend restart alone may leave a cached list until TTL expiry; explicit reload is required when immediate read-back matters.

MCP results keep error status and all nonduplicate text/media/resource blocks. A successful structured result retains its compact shape only when no additional content would be lost.

## Measurement

`GET /api/monitoring/usage?backend=codex|claude|opencode` exposes bounded raw-event-derived observations. Codex is thread cumulative, Claude is turn-level, OpenCode is completed-message-level. Repeated identities within the scan use the latest observation; do not sum mixed scopes. Cache and reasoning overlap differs across providers. Missing fields, totals and purpose stay unknown; this endpoint is not a billing ledger. `triggerPurpose` correlates explicit goal/cron/heartbeat/review execution records, without assigning an entire cumulative thread total to its latest trigger. Existing monitoring totals remain a separate legacy surface; nested cumulative data is deliberately not injected into its per-turn sums.

`pnpm context:size --baseline-head --max-growth-bytes 0` compares canonical source surface UTF-8 sizes with HEAD, not tokenizer counts. Large conditional Skill procedures live in references while routing, safety and completion rules remain at entry. This report does not measure the exact effective context of a live conversation.

## Experimental gates

Semantic retrieval, no-progress heuristics, completion batching and narrower Skill exposure require measured task-quality evidence before promotion. `pnpm retrieval:evaluate` compares labelled lexical results and supplied embeddings without issuing paid API requests. `pnpm efficiency:evaluate` compares paired task artifacts and fails on quality regression. `pnpm recall:benchmark` runs reproducible Japanese/English SQLite fixtures. These are not substitutes for real-model task success.

`pnpm handoff:validate <current> <previous>` reports evidence change and groups all terminal/pending jobs without suppressing failures. The counterexample tests demonstrate why unchanged state during a background build cannot justify automatic stopping, and why batching must retain failed-job evidence. Automatic no-progress stopping and delayed completion delivery are not enabled. Conversation review behavior and prompts are out of scope.

## Existing controls retained

- Cron command probes (`always`, command success, exit code, stdout literal/regex) execute before the LLM in `src/runtime/cron-runtime.ts`.
- Product configuration already controls feature and Skill exposure in `src/config/product-config.ts`; keep explicit overrides instead of guessing capabilities from model names.
- HTTP backend capability guards reject unsupported control operations before dispatch. New usage observations preserve backend identity rather than fabricating uniform availability.

## Source and runtime

Tests/build verify repository source. Context publication, runtime cache reload and daemon deployment are independent gates. Do not publish dirty common source. No migration is applied to the resident daemon merely by creating a migration file.
