# Managed Chrome profiles

The single persistent Browser Profile, `nexus`, belongs to one Nexus installation on a macOS host. It is not a project, Thread, provider account or Google account. It contains its own ordinary stable Chrome user-data directory. Chrome retains responsibility for authentication, encryption, cookies and storage.

## Manage profiles

Enable the Browser feature and install ordinary stable Google Chrome in `/Applications`. Use the local host's standard Nexus command.

```sh
nexusctl browser list
nexusctl browser login
nexusctl browser status
nexusctl browser stop
```

All persistent operations use `$NEXUS_HOME/browser/profiles/nexus/chrome`, with Chrome's Default profile inside that directory. New named profiles are not supported. Use an explicit anonymous session when authentication must not be shared. Do not copy an everyday Chrome profile into this store.

`login` creates the `nexus` profile if absent and opens the managed Chrome, or a new tab if it is already running. Complete service sign-in yourself; automation uses the same Chrome, so attached sessions can stay open and no restart is needed. You can also sign in directly in a tab that automation opened. The debugging listener is active during sign-in. Chrome still stops when the last session closes, including a window opened by `login`, so run `login` again if that interrupts a sign-in. `stop` requests normal termination of the verified managed instance and confirms it exited. It does not terminate the user's other Chrome instances. Active attached sessions must be closed before stop.

List and status are observational. Their JSON records contain the ID, lifecycle status and number of session leases. Status is one of `absent`, `stopped`, `starting`, `running`, `unreachable` or `error`. The last two indicate that readiness or ownership could not be confirmed; use the error code and local Chrome UI to resolve the condition. Authentication is verified on the destination service, not inferred from the profile's lifecycle.

To permanently delete a **stopped** profile with no attached sessions:

```sh
nexusctl browser remove nexus --confirm
```

This deletes that profile's Chrome data, including cookies and saved browser state. It does not delete other profiles or the legacy Browser store.

## Automation ownership

The Chrome profile manager is the internal lifecycle boundary for the agent-browser integration. An intentional first session open creates the `nexus` profile if absent, acquires a lease and launches stable Chrome with a loopback debugging port derived from the launch generation (port 0 would make sites see `navigator.webdriver` and can block sign-in). Each session lease belongs to a specific profile generation. Later commands require an existing lease and the same live generation. A session must close its own daemon/targets before releasing its lease. The last release also verifies normal Chrome shutdown under the same profile lock, retaining the lease if shutdown cannot be confirmed. Authentication data remains on disk. Lost generations are explicit failures; the caller must reconcile or close the old session before a fresh open.

The manager uses a per-profile OS advisory lock for startup, lease changes, stop and removal. It records a launch generation before creating Chrome and verifies process identity, executable, the Chrome singleton lock, the debugger listener's PID and loopback address, and the exact browser endpoint before returning it. No global active browser or arbitrary port is selected. Chrome startup and normal shutdown have bounded waits. No automatic force-kill or cross-generation action replay is performed.

The debugging listener permits powerful same-user local access. A profile shares its cookies, storage and external application state between attached sessions; pinned tabs are not account isolation. Use explicit anonymous sessions for operations that must not share authentication. The manager is not a sandbox against processes running as the same OS user, and it does not expose a remote debugger endpoint.

## Page commands

Use the default shared profile without extra options for every command within the Thread or managed execution. For manual work outside a Thread, supply an explicit isolated scope.

```sh
nexus browser --scope manual-work open https://example.com
nexus browser --scope manual-work snapshot -i
nexus browser --scope manual-work tab list
nexus browser --scope manual-work close
nexusctl browser status
```

Explicit `--anonymous true` selects an isolated browser and does not reuse authenticated Chrome data. Specify it on every command in that session; this mode is also required on non-macOS hosts. Shared-profile downloads and domain restrictions require anonymous mode from the initial open. Page commands are scoped to owned target IDs. Each explicit session open uses a fresh upstream daemon identity while retaining the logical owner identity. A lost tab requires an explicit replacement or selection of another owned target. New tabs are recorded as blank targets before navigation; implicit popups are not adopted or operated on. Shared CDP uses strict upstream pinning. Anonymous batches check the target between each step because the isolated browser can change its active tab; if the binding changes, the batch stops and the operator must recover and explicitly select an owned tab before continuing. The browser wrapper is not an OS sandbox or an atomic guarantee against asynchronous same-browser target changes. A lost daemon does not replay page actions. The close operation may reconnect using a fresh daemon identity to the same verified Chrome generation solely to close recorded targets. If target creation was uncertain or ownership cannot be established, quit the exact dedicated Chrome instance normally and recheck the lease; no foreign target is adopted.

`nexus browser help` lists the accepted grammar. It is a closed vocabulary: CDP access, launch flags, session switches, plugins, cookie/storage/auth export, `set headers` and `set credentials` are rejected. Ordinary UI actions (click, key, pointer and selection input) need `--confirm-action true` on the shared profile only; `eval`, `upload` and `download` always need it. `get html`, `console` and `errors` can expose signed-in page secrets and require `--anonymous true`. `get html` redacts `value` attributes and URL queries, but other markup, including inline scripts, is returned as the page has it. `get attr` rejects `value` and secret-like `data-*` / `aria-*` names; this is a name filter, not a content guarantee.

Screenshots, PDFs and anonymous downloads use a private per-session artifact directory. Shared-CDP downloads and network domain restrictions are unsupported and rejected. Uploads use the current authorized work target or the same session's artifact directory; sensitive files require explicit authorization and the separate sensitive-file flag.

## Idle work and cleanup

The host uses the existing Task reconciliation tick for bounded Browser maintenance. After at least 30 seconds without page operations, a Thread's owned tabs can be throttled only when durable state and native execution observation both confirm idle work. New browser commands restore the selected target to live before operating. Reserved sends, running turns, active Goals, questions, approvals, recovery-required states and an occupied session lock prevent automatic throttling. Manual scopes are not subject to Thread-owner throttling.

A completed managed Task/Subagent and a deleted Thread (confirmed by its durable deletion record) are eligible for owner-only session close. Their private artifacts are retained. Independently of Thread-level throttling and terminal owner cleanup, the same host maintenance tick closes each recorded owned tab after one hour without a browser operation on that target, including manual scopes. Navigation, target selection and page operations refresh only the affected target's timestamp; status and tab inventory do not. The exact session lock excludes in-flight commands and uncertain target/action states are left for recovery. If other tabs remain, the session stays open; select a remaining tab or explicitly open a new one if the selected target expired. When all targets expire, close the session and normally stop Chrome on final lease release. Tabs opened by `login` and ordinary Chrome are never swept. Native human interaction inside an automation window does not update the CLI's operation clock. Legacy targets without per-target timestamps receive a full hour of grace on migration. Missing or ambiguous session identity, invalid metadata, and uncertain target or action outcomes are not treated as abandoned merely because time has elapsed.

## Existing data

The former custom driver's runtime store at `$NEXUS_HOME/browser-tool` is not imported, modified or deleted by these commands. Existing Chrome instances must be drained and quit through their own verified lifecycle before the host is switched. Use the fresh `nexus` profile and normal sign-in. Legacy named profiles can be inspected, stopped or removed by explicit ID; existing legacy page sessions accept only `--browser-profile <id> status` or `close` for cleanup. Existing anonymous sessions must be addressed with `--anonymous true`. Do not transfer unknown-encryption profile data or use global Chrome process termination. Legacy data removal is a separate explicitly authorized operation.
