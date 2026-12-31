# Formal verification

## Purpose

Nexus owns executable state contracts for its highest-risk boundaries: durable execution identity, concurrency, recovery, irreversible execution closure and authorization. Use TLA+ and TLC to explore finite abstractions independently of production TypeScript. Model checking complements, rather than replaces, real SQLite, HTTP, adapter and native tests.

## Run

Use Java 17+ for development. On a cache miss the runner also needs the JDK's `jar` command. The [upstream Clarke release](https://github.com/tlaplus/tlaplus/commit/5e4bb0c6d36f18541dce9c5b22bc077b8445d5ff) replaces its binaries in place, so `tool.url` records provenance, not a stable download. The separate `toolArchive` pins the [TLA+ extension build](https://github.com/tlaplus/vscode-tlaplus/actions/runs/47614188928) distributed on Open VSX. The runner checks its SHA-256 before extracting only `extension/tools/tla2tools.jar`; it never installs or runs the extension.

The jar must match the [original TLC build](https://github.com/tlaplus/tlaplus/actions/runs/47610177947/job/145965117398) pinned by `tool.sha256` before entering ignored `tmp/formal/` and before every use. An offline copy via `TLA2TOOLS_JAR` must match the same digest. Changing the transport cannot authorize a different binary: an actual tool upgrade requires reviewing the mappings and refreshing fingerprints. Nothing is added to the runtime or application package.

```sh
pnpm verify:formal --check-sync
pnpm verify:formal --gate
pnpm verify:formal --model thread-execution
pnpm verify:formal --model task-goal
pnpm verify:formal
```

The default run examines all registered cases. A known current violation still produces a nonzero exit. The gate runs current passing models and their negative controls only; it checks synchronization for every selected model, identifies excluded known violations/design cases and deeper exploration cases, and fails for stale inputs, tool failures, unexpected violations or missing expected negative-control violations. Logs and counterexample evidence are written to ignored `tmp/formal/results-*/` directories. Each TLC case uses one worker, a bounded heap and a timeout; increase bounds deliberately, not by removing invariants.

## Source mapping and maintenance

The manifest at `tests/formal/manifest.json` is the index and single owner of model scope, environment assumptions, source-to-model mappings, expected case results and review evidence. Each model has its own directory containing a TLA+ module and TLC configurations. A source fingerprint includes the contents of declared implementation/specification files, model and configurations, contract metadata and pinned tool identity. This also detects uncommitted changes. The recorded Git commit is the review base; the fingerprint includes any reviewed working-tree edits and avoids a self-referential commit hash.

When designing or changing a covered contract:

1. Read the mapped code and specification; inspect actual changes since the recorded review. Extend the source mapping if a new dependency changes a modeled property.
2. Review each affected transition, guard and failure path. Revise the model when needed. Never edit a property solely to make the checker pass.
3. State finite bounds and environment assumptions; include a negative control with an exact expected violation. Distinguish proposed behavior from current behavior.
4. After explicitly reviewing correspondence, record the review:
   ```sh
   pnpm verify:formal --model thread-execution --record-sync
   ```
   This runs all selected cases and records the fingerprint only when each result matches its declared expectation. It cannot establish correspondence automatically. An expected known violation remains a violation, not a successful production guarantee.
5. Run the sync and passing gate, reproduce actionable counterexamples at the real implementation boundary, and track them in GitHub Issues. Link the exact property, trace and affected code. Keep models and behavioral changes in the same reviewed change set.

## Interpret results

| Result | Meaning |
| --- | --- |
| PASS (bounded model) | All declared properties held in the explored finite model; correspondence to source was reviewed, not mechanically proved. |
| NEGATIVE_CONTROL_DETECTED | A deliberately unsafe configuration violated the exact named property. |
| VIOLATION (known #…) | The current model exhibits a tracked counterexample. Excluded from the passing gate. |
| DESIGN_PASS | A proposed resolution passed the bounded model, not evidence of shipped behavior. |
| SIMULATION_PASS | All sampled safety traces passed at the recorded seed, count and depth. Not exhaustive or a liveness proof. |
| STALE | Declared source/model content or contract metadata changed; review correspondence before recording synchronization. |
| BLOCKED / UNEXPECTED | Missing prerequisite, timeout, invalid model or unexpected result. No passing claim. |
| UNMODELED | A domain or contract not yet modeled. |

## Current coverage

- **ThreadExecution:** one immutable Thread, two initial Queue entries and one manual send identity. Checks at-most-once acceptance, truthful receipts, exclusive claims, requeue before a send after a transient catalog failure, pause on uncertainty and irreversible closure of unsettled Queue work. Explicit operator steer, registration retries, actor revocation and adapter behavior remain separate.
- **TaskGoal:** one terminal ordinary Task notification and one stable receipt. Closure records either accepted delivery or explicit abandonment without another native send. A negative control leaves a pending notification after closure. Historical #86 migration is checked separately.
- **GoalContinuation:** one captured Goal or attached Task request, sibling completion, replacement Goal/request and irreversible closure. Checks final admission ownership after pause, cancellation, replacement or closure and accepted-receipt replay.
- **GoalRequestClaim:** one prior and one replacement request on the same Goal, a delayed snapshot, an accepted receipt and token-fenced settlement. A stale receipt must not settle the replacement.
- **GoalIdleAdmission:** up to four accepted automatic turns per segment under direct, native-controlled or unverified policy and one attached Task. Unresolved approval and Task waiting prevent automatic dispatch; only direct mode may pass three. Negative controls check each condition separately. This does not verify a live provider or prove progress.
- **Interactions:** one approval and one question across competing revision views and irreversible closure. Checks exclusive response claims, revision conflicts, matching native outcome and absence of actionable closed requests. The model also rejects claims after the approval deadline while allowing an earlier claim to finish. Delayed pending-list snapshots remain outside the slice.
- **Automation:** two committed Automation events, definition revision, ancestry, FIFO claims, archive/restore and irreversible closure. Checks exclusive admission, receipt evidence, exclusion of closed source dispatch and atomic skip of the claim and queue when a Bot Automation pauses on a burst. The burst predicate is abstract. SQLite tests check the time window and notice. Idle quiet-window checks and schedule arithmetic remain separate.
- **BotWakeAdmission:** one ordinary wake and one peer message, up to three fixed batches. A claim includes every pending ordinary wake. Peer eligibility may delay inclusion. Checks send-time validity, at-most-once acceptance and cancellation across Home changes, invalidation and crashes. No bound on delivery time is implied.
- **HostLifecycle:** one graceful/forced restart or approved update, durable activity, uncertain native probe, deadline and startup evidence. Checks maintenance admission, safe drain and truthful startup completion. Multiple operation IDs, provider maintenance, actual Git/build/process operations and the direct CLI drain-to-restart gap are excluded.
- **ClientSync:** one Thread cache, monotonic event cursor and Queue revision, closure observation, delayed snapshot/delta and stale cursor invalidation. The delayed reset guard models Mobile HTTP sync. Desktop SSE eviction and reconnection ordering, content-level reconciliation and disposed connections remain separate.
- **Worktree:** one scoped removal identity, one managed checkout and possible replacement revision, protection/dirty/reference checks, ambiguous Git results and interrupted receipt replay. Checks safe removal and at-most-once Git invocation. Creation, registration, path normalization and concurrent external filesystem changes are excluded.
- **ContextPublication:** one shared Skill with two managed files and one unrelated backend file, selection, origin, byte comparison, partial publication and crash. Checks truthful observed publication, preservation of unmanaged files on the ordinary non-pruned surface, and preflight of a second backend before writing the first. Antigravity, MCP, project Context and concurrent source mutation are outside the slice.

- **ExecutionComposition:** competing Queue, Goal and Task reservations, native admission, ambiguous effects, crash recovery, irreversible closure and ordinary archive/restore. Exhaustive bounds are one or two Queue items; sampled traces use five. Controlled provider doubles and synthetic external markers do not establish native behavior.

- **WorkerComposition:** managed and ordinary Task attachment claims, writable-policy/definition revalidation, Goal replacement, result receipt replay, token fencing and irreversible closure. Exhaustive and sampled cases include ordinary siblings. Historical #93 migration is checked separately.

- **NotificationContext:** one optional notification snapshot per enrollment across two scopes. Checks explicit consent, opt-out scrub, in-flight uncertainty, scope isolation and immutable first acceptance; delivery provider behavior is outside the slice.
- **ReleaseHandoff:** one candidate, previous release, durable selection intent, two competing gateway identities, exclusive database ownership, correlated readiness, interrupted launch and automatic rollback before any candidate launch. Actual filesystem durability, OS process lifetime and migration are separate implementation boundaries.
- **ReleaseRecoveryRetention:** explicit offline recovery with owner and migration-compatibility guards, four release roots, old process references and reclamation observation across a changed selection epoch. The actual SQLite integrity check, filesystem ownership and process observations are verified outside the bounded model.
- **ListenerOwnership:** two competing processes, exclusive listener, recovery before admission, startup heartbeat, representative Task poll and Cron claim. Checks no recovery after failed bind, no premature graceful handoff and no scheduler restart after stop. Deadline exit is distinct from a graceful drain.
- **AutomationSettlement:** one retained manual request identity across a normal callback or stale-claim recovery; checks durable receipt priority, recurring and one-shot definition disposition, retry identity and conflicting fingerprints. Exact schedule arithmetic and authentication are covered outside the model.

- **FreshThread:** one source and one actor-scoped creation receipt, ordinary Archive eligibility, concurrent revision change, restoration and replay. Checks one child per request, independent context, no forced Archive and no archival on receipt replay. Actual target resolution and SQLite atomicity are verified in integration tests.

- **HookAuthorization:** two devices and two Context scopes with bounded management request identities, plus a separate one-package/backend runtime slice with two source digests and activation tokens. Checks management scope, obsolete request confirmation, cached registration admission, matching launch marker and reconciliation of selected owned entries on a disabled backend, current publication membership and checkout replacement. Exact source bytes, wall-clock expiry, native trust, process-launch marker propagation, filesystem durability and publication recovery are separately tested boundaries.
- **TimelineNavigation:** two prefetch request identities, explicit navigation, follow intent and delayed scroll-frame epochs. Checks cancellation precedence, late page merge/loading ownership, preservation of follow intent and current scroll ownership, including the deferred frame’s rendered range. Native scroll geometry and actual HTTP timing remain separate.
- **NativeFork:** one actor-scoped request on a live source Thread. A durable attempt precedes provider dispatch. Loss before or after native allocation blocks same-request retries and Context Handoff, and a committed child supplies replay evidence. Provider reconciliation and distinct requests remain separate.
- **TaskRunner:** one Task and one owned POSIX group. A timed-out leader may exit while the group remains. Confirmed timeout requires evidence the group has gone, and a result published before process exit outranks a missing-process observation. PID reuse, escaped descendants and real-time bounds are outside the slice.
- **TaskResultRouting:** one terminal Task, fixed Goal or ordinary owner, and a transient lock failure at lookup, claim or receipt acknowledgement. Checks exclusive notification route and stable acceptance replay.
- **HookLock:** two competing processes and crash/release/reacquisition of a SQLite writer lock. Actual OS locking is exercised by killing a fixture process; filesystem corruption and mixed old publication protocols are outside the model.

The detailed scope, exact mappings and assumptions are in the manifest. Do not treat model names as comprehensive feature coverage.

## Composition and evidence

Compose domains around shared admission, immutable ownership, durable identity and lifecycle boundaries. Review whether each component's environment assumptions are enforced by other components. Use explicit parameters for larger exhaustive runs and fixed-seed random traces; keep deeper checks separate from the bounded gate. The default model run and record-sync execute registered deeper cases. Do not count simulated states as distinct or exhaustive states. Translate relevant traces into actual HTTP/storage tests and inject faults at real boundaries (delayed backend preparation, lost acknowledgement, abrupt subprocess termination). Use native/real-provider acceptance separately; controlled doubles do not establish real-provider or device behavior. Generalized mathematical proof remains a separate obligation for properties that must hold independently of the bounds.

## Extend coverage

Use small separate models with bounded actors, identities and fault classes; compose only shared boundaries where the interaction introduces distinct risks. Extend the unmodeled boundaries within the Core domains, including Subagent authorization, idle Event trigger admission, multiple maintenance identities, cross-host client cache ownership, Project registration/Worktree creation, and other Context surfaces. Keep Connect identity, entitlement and delivery models in its own repository. Cover recovery and permission changes explicitly. Build a larger integrated model only when its state-space cost and properties justify it.

Use the project-local `verify-formal` Skill to maintain this workflow. Existing unit/integration/native testing remains authoritative for actual implementation behavior.

## Historical migration and recovery fork

`legacy-context-migration` enumerates historical receipt/notification, Task, Goal, sibling and queue dispositions for migration 039. `recovery-fork` checks work-target isolation, committed history only, independent child authority and irreversible closure. Both are bounded safety abstractions, not proofs of SQL execution or provider/filesystem isolation. Their negative controls intentionally remove the corresponding guards. Populated SQLite and real HTTP/storage tests are the complementary checks.
