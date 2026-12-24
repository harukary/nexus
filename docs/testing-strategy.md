# Testing and release verification

## Principle

Each behavioral invariant has one primary owner: the smallest real production boundary that can prove it. Higher layers test their additional obligations, not the same invariant again. Test count, line coverage and mock call counts are not quality goals by themselves.

## Contract ownership

| Area | Primary test boundary | Additional higher-level checks |
| --- | --- | --- |
| Parsing, normalization, policy, scheduling arithmetic | Pure production functions | Representative integration with the actual caller |
| Persistence, idempotency, concurrency, migration, recovery | Real SQLite and production migrations | Runtime orchestration and externally visible state |
| HTTP authentication and authorization | Real Fastify routes; centralized endpoint matrix for shared auth | Resource-specific access, isolation and denied mutations |
| HTTP and configuration | Actual request, state change and read-back | CLI or client checks only for distinct serialization and entrypoint behavior |
| Native backends | Real adapters with native protocol fixtures | Durable thread/session/event flow; explicitly enabled native smoke |
| Host commands and installers | Real scripts against isolated OS/service fixtures | Actual installed-host checks when required |
| Secrets and context publication | Real file, process and publication boundaries in temporary directories | Public source audits, access controls and failure recovery |
| Shared Mobile/Desktop client | Shared client code, currently exercised in the Mobile suite | Platform-specific storage, transport, UI and device behavior in each app |
| User-facing workflows | Real client UI and runtime where available | Representative critical journeys, not repeated lower-level permutations |

Use `tests/unit/` for local behavior, `tests/integration/` for real modules together, `tests/contracts/` for machine-readable external contracts, and `tests/e2e/` for opt-in runtime/native checks. Existing test locations may be retained when moving them would add churn without improving ownership.

## Test design

- Preserve distinct security, data loss, duplicate dispatch, concurrency, isolation, migration and recovery failure modes.
- For a shared implementation, cover its actual decision branches once. Test each native backend, entrypoint or format only for behavior that differs at that boundary. Avoid Cartesian products of independent options and failure causes.
- Prefer realistic state and round trips over successful status codes alone. Use real SQLite, real temporary files, real HTTP request handling and production parsers.
- Substitute external APIs, OS processes, device storage and clocks only where needed. Explicitly configure expected external mutations, reject unexpected operations, and use the returned data or persisted state to verify behavior. A protocol fixture does not prove live provider compatibility.
- Do not repeat the production implementation in a fixture, assert private helper calls as a substitute for behavior, or fix natural-language wording and source text as a test contract. Validate document syntax and references with audits.
- Replace or extend the existing owner when fixing a regression. Add an independently named case when it represents a distinct failure or invariant, not another spelling of the same input.
- Before deleting a regression test, identify its surviving owner and verify the replacement against the original requirement. Do not merge unrelated checks solely to reduce the runner's test count.

The event-type inventory snapshot at `tests/contracts/__snapshots__/` changes only with an intentional event contract update. Migrations already used by installed databases remain in the source tree.

## Formal verification

Use bounded TLA+/TLC models for state-machine, concurrency, durable ownership and recovery contracts where enumerating concrete examples is insufficient. See [formal verification](./formal-verification.md) for source mapping, negative controls, result categories and maintenance. Model checks complement implementation tests and do not establish production correctness on their own.

## Continuous integration

CI runs on pull requests and manual dispatch, not on pushes to `main`, to limit GitHub Actions usage. Run the local verification below before pushing directly to `main`. CI runs these source checks on Ubuntu with Node.js 26 and pnpm 10:

1. Install dependencies using the lockfile.
2. Run `pnpm lint` (TypeScript typecheck and unused-code checks).
3. Run `pnpm context:audit:public` and the common Skill content audit.
4. Run `pnpm check:cli-api-docs`.
5. Run `pnpm test --maxWorkers=4`.
6. Run `pnpm verify:formal --gate` (bounded current models, negative controls and source synchronization; known violations are reported separately).
7. Run `pnpm build`.

There is no path filter. A manually dispatched workflow may additionally run `pnpm test:coverage --maxWorkers=4`. Passing CI validates the checked-out source, not the running daemon, native login or an external integration.

## Local verification

Run focused tests while editing, then the applicable repository gates:

```bash
pnpm lint
pnpm test --maxWorkers=4
pnpm build
pnpm context:audit:public
pnpm check:cli-api-docs
```

On the development host, serialize heavyweight work using the host's execution queue. For client changes, run the appropriate `pnpm --dir apps/mobile test` and `pnpm --dir apps/desktop test` suites and typechecks. Desktop UI checks use `pnpm --dir apps/desktop test:e2e`; device and real host workflows require their own verification.

Coverage is diagnostic: `pnpm test:coverage` generates the report and `pnpm test:coverage:diff` compares it with `.coverage-baseline/baseline-summary.json`. Do not refresh the baseline to hide unexplained regressions. Inspect missing behaviors, not just percentages.

Real backend, device, browser and authenticated service checks are opt-in and conditional on available credentials. A skipped test is not evidence of success. On an authenticated host, `pnpm test:e2e:real-antigravity-acp` verifies native ACP authentication, model discovery, one bounded response, durable history and idle state in an isolated workspace; it consumes provider usage.

## Completion

For a fix, verify that the regression test fails without the correction. For consolidation or refactoring, check surviving contracts and the full applicable suite. Report independently the test results, skipped cases, build, Context publish/reload, and actual running-service or user-facing verification. A successful source build does not restart a daemon or update generated backend instructions.
