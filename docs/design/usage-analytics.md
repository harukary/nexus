# Threads & Bots Usage Analytics

## Problem & Motivation

Nexus already persists backend telemetry events (`claude_backend_events`, `codex_backend_events`, `opencode_backend_events`, `antigravity_backend_events`), conversation inputs (`conversation_inputs`), and Bot ownership (`bots`, `conversations.bot_id`, `conversations.bot_role`), yet operators currently cannot answer core token-efficiency questions:

- Which **Threads**, **Bots** (`home` vs `work`), **Projects**, and **trigger origins** (`human`, `cron`, `system`, `task`, `goal`) consume the most token load?
- Where is **KV-cache / prompt cache efficiency** degrading (for example, cold cache rewrites after 5-minute or 1-hour TTL expiry on resumed Threads or periodic Bot wakes)?
- Which long-running Threads are accumulating high context-window load and should be forked or handed off?

Raw backend events are per-provider diagnostic records with different scopes, and `conversation_turns.metadata_json` stores only the final step (`latest_sample`) for Codex and OpenCode. Neither aggregates across Threads or Bots.

## Design Principles

1. **Preserve provider honesty (never fabricate missing metrics)**:
   - Backends with exact token telemetry (`claude`, `codex`, `opencode`) record normalized exact token counts (`token_metrics_kind = 'exact'`).
   - Turns that only have context-window snapshots (`antigravity` `usage_update` without a readable transcript) record `token_metrics_kind = 'context_only'` with `step_count`, `peak_context_used`, `context_window`, and `sum_step_context`. Exact token totals and weighted scores are kept `null` rather than estimated.
2. **Normalize provider semantics at ingestion time**:
   - **Claude (`backend.claude.usage` + `backend.claude.assistant_usage`)**: `input_tokens` is uncached input; `cache_read_input_tokens` is cache read; `cache_creation.ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens` split cache-write TTLs accurately; `output_tokens_details.thinking_tokens` provides reasoning tokens; `assistant_usage` tracks step count and peak context.
   - **Codex (`thread/tokenUsage/updated`)**: `tokenUsage.total` is thread-cumulative and `inputTokens` **includes** `cachedInputTokens`. We compute idempotent per-turn deltas via `usage_session_watermarks` and normalize `uncached_input = max(0, delta_input - delta_cache_read)`.
   - **OpenCode (`backend.opencode.usage` + `backend.opencode.step_ended`)**: `backend.opencode.usage` is session-cumulative (delta-tracked via `usage_session_watermarks` when present) and `step_ended` provides per-step token sums, step counts, and peak context.
   - **Antigravity (`backend.antigravity.usage_update`)**: Each snapshot updates `step_count`, `peak_context_used`, `context_window`, and `sum_step_context`. Snapshots never downgrade a turn that already has exact counts.
   - **Antigravity transcript (`backend.antigravity.token_usage`)**: see [Antigravity token counts](#antigravity-token-counts).
3. **Single comparable load score (`weightedTokens`)**:
   - For `exact` turns:
     `round(uncached_input * 1.0 + cache_write_5m * 1.25 + cache_write_1h * 2.0 + cache_write_other * 1.25 + cache_read * 0.1 + output * 5.0)`
   - This reflects relative provider token cost weight across uncached input, cache writes, cache reads, and outputs even when users operate on subscription plans.
4. **Durable ledger + one-time backfill**:
   - Migration `051_usage_analytics.sql` creates `usage_turn_ledger` (1 row per `(workspace_id, backend_kind, backend_session_id, turn_id)`) and `usage_session_watermarks` (cumulative baseline tracking for idempotent turn deltas).
   - New backend events update the ledger synchronously when persisted via `SqliteStore`.
   - Existing raw backend events are backfilled once (guarded by a `usage_analytics_backfill_state` marker) so existing installations immediately see historical analytics.
5. **Live metadata resolution**:
   - Queries `LEFT JOIN` current `conversations`, `conversation_project_bindings`, `projects`, and `bots` so renamed titles, re-bound projects, and Bot labels stay up to date while preserving snapshots for archived/deleted threads.

## Antigravity token counts

ACP reports only context usage, so token counts come from the CLI's own transcript at `<nexusHome>/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript.jsonl`.

- Only `step_index`, `type`, `created_at`, `model`, and the token counts are taken. Conversation text, thinking, and tool output are never returned, logged, or stored.
- `input_tokens` excludes cache reads. There is no cache-write or separate reasoning field, so both are `0`.
- **Live turns**: the file size is noted before the prompt is sent; lines appended by the time the turn ends are summed and recorded as one `backend.antigravity.token_usage` event. The event replaces the turn's counts, so replay is idempotent.
- **Earlier turns**: at Host start, context-only rows are filled from the transcript. Steps are grouped per prompt (from one `USER_INPUT` to the next) and assigned to the turn whose `turn/started`–`turn/completed` span they overlap; a turn whose initiating prompt did not overlap takes the latest unmatched prompt from the preceding 120s. Prompts outside every turn (direct CLI use) are ignored. Missing or broken transcripts leave rows unchanged and are retried at the next start.

## Pricing

Subscriptions and free-tier variants (`:free`, `-free`) use paid API-equivalent rates for the base model. Unknown prices remain null. USD is computed when a query is read; the ledger stores no amounts, so a rate change applies to past turns without a migration. Rates are looked up in this order:

1. `$NEXUS_HOME/pricing.json` (local override, re-read when it changes; an invalid file is ignored as a whole).
2. The public [LiteLLM price list](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json), fetched without authentication at most once a day (first check 10s after start, then every 6h), capped at 32MB with a 20s timeout, and cached in `$NEXUS_HOME/data/pricing-catalog.json`. A failed fetch keeps the previous tables. `NEXUS_PRICING_SYNC=off` disables automatic fetching; `POST /api/monitoring/analytics/pricing/refresh` fetches on demand.
3. The built-in table in `src/storage/usage-pricing.ts`.

Override example (USD per 1M tokens; `cacheRead` and `cacheWrite5m` default to `input`, `cacheWrite1h` to `cacheWrite5m`):

```json
{ "models": { "example-model": { "input": 2, "output": 10, "cacheRead": 0.1 } } }
```

Long-context rates apply to a whole turn when its peak request context exceeds the model's threshold. The ledger keeps per-turn sums, so this is an approximation when only some requests of a turn were long. Placeholder names such as `<synthetic>` are neither priced nor listed as unpriced. Summary responses report `pricingVersion` and `pricingSource`.

## SQLite Schema (`051_usage_analytics.sql`)

- `usage_turn_ledger`:
  - Key: `(workspace_id, backend_kind, backend_session_id, turn_id)`
  - Dimensions: `conversation_id`, `project_id`, `bot_id`, `bot_role`, `input_origin`, `causal_origin`, `model`, `reasoning_effort`, `started_at`, `updated_at`, `prev_turn_gap_sec`
  - Metrics: `token_metrics_kind`, `uncached_input_tokens`, `cache_read_tokens`, `cache_write_5m_tokens`, `cache_write_1h_tokens`, `cache_write_other_tokens`, `output_tokens`, `reasoning_tokens`, `weighted_tokens`, `step_count`, `peak_context_used`, `context_window`, `sum_step_context`, `tool_calls`
- `usage_session_watermarks`:
  - Key: `(workspace_id, backend_kind, backend_session_id)`
  - Tracks `current_turn_id`, `baseline_*`, and `latest_*` totals so repeated cumulative updates within a turn overwrite cleanly without double-counting, and monotonic resets drop baseline to `0`.
- `usage_analytics_backfill_state`:
  - Singleton marker (`version = 1`) recording completion of the one-time historical backfill.

## HTTP API Contract

All endpoints live under `/api/monitoring/analytics/*` behind the standard host authentication guard.

Common query parameters:
- `workspaceId?: string` (default `"default"`)
- `range?: "24h" | "7d" | "30d" | "all"` (default `"7d"`)
- `from?: string`, `to?: string` (ISO-8601 overrides)
- `backend?: "codex" | "claude" | "opencode" | "antigravity"`
- `projectId?: string`
- `botId?: string`
- `origin?: string`

Endpoints:
1. `GET /api/monitoring/analytics/summary`
   - Overall KPIs (`totals`), cache-gap buckets (`first_turn`, `within_5m`, `5m_to_1h`, `over_1h`), breakdowns (`byBackend`, `byOrigin`, `byProject`), `daily` trend buckets, `resumption`, `recovery`, and an empty `insights` array.
2. `GET /api/monitoring/analytics/bots`
   - Per-Bot summary combining `home` vs `work` breakdowns, wake counts from `bot_wakes`, cache hit rate, turns following a gap over one hour, and associated Bot threads ordered by load.
3. `GET /api/monitoring/analytics/threads`
   - Ranked Thread list with `sort` (`weighted` | `cost` | `cache_write` | `cache_read` | `context_load` | `turns` | `recent`) and `limit` (default 50, max 200). `totalCount` counts all matching conversations before the limit.
4. `GET /api/monitoring/analytics/threads/:conversationId`
   - Thread summary plus chronological per-turn breakdown (`turns[]`) showing context growth, cache hit rate, gap since previous turn, and token composition.
5. `GET /api/monitoring/analytics/skills`
   - Skill usage & structural efficiency analytics combining:
     - Strict skill-read extraction (`usage_skill_events`, migration `052_usage_skill_events.sql`) from structured `Read`/`read_file` tool events across Claude, Codex, Antigravity, and OpenCode (excluding `grep`/`rg`/`audit`/reasoning noise) plus explicit `/skill` invocations (`conversation_messages.invocations_json`), backfilled once.
     - Live filesystem catalog audit of configured shared (`common`/`user`) Skills (`mode`, `frontmatterBytes`, `bodyBytes`, `totalBytes`, `lines`, `refCount`, `refBytes`, `packageId`, `revision`).
   - Returns `catalogTax` (total `auto` frontmatter footprint vs zero-use and rare auto skills), per-Skill items (usage counts, reference reads, structural flags), and actionable `insights` (`unused_auto_skills`, `heavy_frontmatter`, `monolithic_skill`, `unused_heavy_references`).

## Shared Client, CLI, and UI Surfaces

- **Shared Client (`@nexus/client/usageAnalytics` + `NexusApiClient`)**:
  - Exports all response types, query types, and shared formatting helpers (`formatTokenCount`, `formatCacheHitRate`, `formatGapDuration`, `formatByteSize`, `contextPeakPercent`).
  - Adds `getUsageAnalyticsSummary`, `listBotUsageAnalytics`, `listThreadUsageAnalytics`, `getThreadUsageAnalytics`, and `listSkillUsageAnalytics` to `NexusApiClient`.
- **CLI (`nexusctl usage`)**:
  - `nexusctl usage summary|bots|threads|thread <conversation-id>|skills` with `--range`, `--backend`, `--project`, `--bot`, `--origin`, `--scope`, `--mode`, `--unused-only`, `--sort`, `--limit`, and `--json` / `--pretty`.
## Dashboard

Home shows API equivalent, turns, Wasted and observed limit downtime per Weekly subscription, every tracked Weekly subscription, and `Models`, `Bots` and `Threads` breakdowns. A subscription opens its Weekly cycles, weekday by four-hour activity and input origins. Live current quotas stay in Providers > Usage. Clients send `tzOffsetMinutes` (−840 to 840, default UTC) for the activity cells, and retry without it when an older Host rejects it.

Weekly cycles come from up to 35 days of observations of each pool's most recently observed Weekly window, in the backend's latest account scope. Up to four are kept. A completed cycle's wasted share is 100 minus its last reading, and is marked approximate when that reading is more than 35 minutes before the reset. The current cycle has no wasted share. Stalled time spans consecutive readings at 99.5% or above and never bridges a gap over 35 minutes, so a single reading counts as zero. `$/1%` divides recorded API equivalent by consumed percentage over the kept cycles that have recorded turns. Outside activity raises the percentage without adding dollars. Additional Codex limit groups have no ledger attribution, so their amounts are unknown.

`bots` and `directThreads` partition the selected turns. `poolShares` is computed separately against each pool's current reset period, by API equivalent where priced and by tokens otherwise. Shares from different pools are never added. Used and wasted quota percentages and limit downtime are reported per subscription only, never averaged or summed across them. `models` has one row per pool and model. Default JSON export omits `bots`, `directThreads`, `models` and `breakdown`.

Desktop and Mobile request `GET /api/monitoring/analytics/summary?view=dashboard&range=7d` via `getUsageDashboard`. Omitting the view retains the legacy response. The dashboard skips historical series, failures and recovery scans. Home offers 24h, 7d and 30d. The hero counts each dollar once. Its Claude color includes Claude/GPT subscription dollars. Subscriptions always separate those accounts. Skill usage and clipboard JSON are in the overflow menu. Aggregate JSON excludes identifiers and names of entities. Detailed export requires opt-in and includes private metadata.

The overview response (no `kind`) adds `usage`: range totals and one entry per calendar day in the viewer's offset, computed from the ledger rows already loaded. A turn without token counters, including context-only telemetry and a row whose result never arrived, is counted in `unmeasuredTurns`. `tokens` and the amount are null when nothing could be measured or priced, so clients do not show zero. Cache writes count Claude turns and Codex or OpenCode turns that reported a positive value. Antigravity transcripts have no such field. OpenCode reasoning is included in output.

Desktop shows these at the top of Home with an API equivalent / Tokens switch that changes the period total and the daily bars together. The estimate is labelled apart from provider-observed subscription percentages. The screen carries no missing-data wording: a day with some turns left out shows `*`, a day with nothing measured shows `—`, and unmeasured values show `—` instead of zero. Accessible names spell these out. Without `usage` (older Host) Desktop keeps the amount and asks for a Host update. Mobile ignores `usage` and draws no daily chart. This replaces the earlier no-daily-chart decision for Desktop only.

Use `kind=bot|project|thread|model|quota` with the corresponding `id` from Home. Entity amounts and token counts cover the selected range. Model groups use the longest active window per pool. Single-pool filters also scope the related rankings. Quota detail covers exactly the chosen reset period. The latest observation for the active account supplies measured usage. Share divides recorded tokens for the same entity or model in that reset period by all recorded tokens in the pool over that period, independent of the selected range. It ignores provider weights and outside activity. The ledger has no account identifier, so account changes inside a period can affect attribution. A missing reset boundary or empty denominator yields no share. Untracked models appear in Other without a share. Only exact token records contribute. OpenCode reasoning is counted separately.

Earlier merged Antigravity counts are split atomically with the missing turn when transcript totals agree. Rapid short replies retain input order. Missing transcripts are left for later retries.

## Result boundaries, windows and resumption

Migration `056_usage_observations.sql` preserves existing totals and flags historical Claude result aggregates without reliable segment boundaries. A Claude CLI process has one segment ID. Store numeric counters for each result with its native UUID when present and its process-local sequence number. Ignore repeated identity within a ledger turn. Sum separate process totals. Within one process, keep the latest report by sequence and flag multiple results because cumulative semantics may vary. Identity-free history retains last-report behavior. Assistant step telemetry measures context and is never added to result token totals. `exact` distinguishes provider counters from context-only telemetry. Always read `uncertainUsageTurns` and per-turn `usageUncertain` and `resultCount` alongside it. Neither the ledger nor price estimates establish provider billing.

Thread and summary windows use the ledger update time. The 24h range rolls back exactly 24 hours. Daily buckets use UTC. Explicit endpoints are inclusive, so for adjacent millisecond-resolution windows use the next start minus 1 ms as the previous end. Skill reads use indexed UTC timestamps normalized on migration and ingestion. Explicit Skill invocations are compared as instants without rewriting messages. `nexusctl usage skills --project <id>` filters both kinds of observation by current project binding. Catalog sizes still describe the Host.

`resumption` compares an observed turn to its preceding ledger turn in the same conversation, including preceding turns outside the filter. The groups distinguish same native session, backend change, new native session, retained Claude, Codex or OpenCode compaction on the previous turn, and unknown. Absent evidence cannot establish a cache hit, expiry, or a reason to split a Thread.

## Account quota history

The summary groups observations by provider and window, using the latest account scope in the selected range. Each window has its own percentage scale. No conversion to dollars or addition across windows is defined.

- `resetEvents` records the first lower observation when usage falls by at least 15 percentage points or falls and the scheduled reset moves forward by more than ten minutes. These are inferred boundaries. `latestResetsAt` is the last reported schedule.
- `consumedDeltaPercent` measures increases above the running peak within each cycle, starting at the first reading in range and at zero after an inferred reset. One observation gives no delta. Changes between samples can be missed.
- `observedIntervals` contains independent runs of consecutive samples at ≥90% and ≥99.5% (displayed as 100%). Each run includes the first and last qualifying timestamps and the peak. Runs can overlap. `capHitCount` and `capHitDates` count the latter runs and list their distinct UTC start dates. Only execution evidence supports a quota stop.
- Chart points retain both sides of inferred resets, run boundaries, adjacent lows and peaks. The usual 120-point budget expands if necessary. Older Hosts omit intervals, so clients leave those details unavailable.

### Execution failures and work during increases

The legacy summary retains provider history. Times use UTC. The failure timeline appears once per provider, even when no percentage samples survive. Each window has a separate, newest-first list of account increases. Older Hosts omit these fields.

- `quotaHistory[].failures` uses the failed turn's update time within the requested range. The key is workspace, backend, native session and turn. A retained terminal event takes precedence over stream errors. Codex can also report a non-retrying error alone. Success, retries, orphan events, preventive Goal pauses, failed usage reads and generic 429s provide no evidence of a limit failure.
- `reason` distinguishes an unspecified usage limit, a 5-hour or weekly limit, a model quota and exhausted workspace credits. `evidence` distinguishes a provider code, a recognized error message and an adapter marker. For example, Claude's 5-hour message identifies a window. Codex's `usageLimitExceeded` alone leaves it unknown. Explicit workspace credit exhaustion takes precedence and has its own count. A separate account status update cannot establish the cause of a turn failure. Raw errors are excluded. Event retention can leave gaps.
- `windows[].increases` compares adjacent readings of the selected account and window before downsampling. Every positive change over elapsed time is visible, including rebounds after corrections. The list therefore need not sum to the cycle-based consumption metric. Gaps over 30 minutes (the unchanged-reading heartbeat) are flagged.
- Candidates started by the later reading and were still active after the earlier one. The Host uses turn start and update times, treating running turns as open. The model is taken from the ledger or the request when available. The two timelines cover the selected workspace and provider across projects, Bots and input origins, independently of ledger filters. A turn may appear in several intervals. No tokens, cost or percentage points are allocated to it.
- A single overlapping turn is still a candidate. Account and quota group identity, external activity, missing samples and reporting delays remain uncertain. Detailed exports can include Thread and Bot references. Aggregate exports exclude them.

## Quota recovery

The legacy summary lists currently running and quota-stopped regular Threads by provider, scoped to the selected window and filters. Bot, system, archived and superseded turns are excluded. The Host checks retained terminal provider errors on failed turns. It sends status and history pointers without raw error text. OpenCode marks known quota failures on the terminal lifecycle event. Older failures without that evidence can be missing from the list. A provider may have several independent accounts or quota groups. Check recent quota readings before parallel work. In a Thread the recovery panel requires matching terminal execution evidence in the loaded history. The latest completed turn and recent completed tool entry are checkpoints only. Check artifacts and unresolved external actions before continuing. A reset time requires an explicit dated provider indication. Model choice and resumption are manual.

## Offline checks

Run `node --import tsx scripts/analysis/usage-benchmark.mjs 1000 2 10` from this repository for a synthetic in-memory Host with 1,000 rows, two in-flight requests per batch and ten batches per route. Output includes response bytes, request latency percentiles and sampled process RSS including the harness. Compare under the same runtime and machine load. This measures local request processing only. See [Automation outcomes](../automation-outcomes.md) for authorized offline attribution and evidence requirements.

## Skill usage observation limits

- A load is a completed `read`/`cat`-style tool item on a `skills/<name>/SKILL.md` (or `references/`) path, a `Skill` tool call, or a Codex `commandActions` read. `global/skills` source paths, searches and edits are not counted.
- Protected home paths are redacted from tool previews, so `makeToolPreview` retains only the Skill name and reference path (`preview.skills`).
- Scope reflects the current catalog by name. Shared `common` and `user` entries take precedence. Other observed names are `repository` when a valid `.agents/skills/<name>/SKILL.md` exists in a registered primary or secondary root of the workspace, restricted to the selected project with `--project`. The rest remain `unlisted`. A name match cannot identify the original checkout or distinguish reused names.
- `--scope repository` reports usage only. These entries have no managed mode or package ID and do not affect shared catalog totals or revision.
- Events recorded before this field existed cannot recover redacted reads or Claude `Skill` calls. Older `zero_use` results are a candidate list, not proof of disuse.
- Sessions run outside Nexus are not observed.
