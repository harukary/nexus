# Nexus Desktop

Development preview for macOS Apple Silicon. Connect an existing Nexus daemon or use the guided fresh local setup. The desktop client does not run its own daemon.

From the repository root:

```sh
pnpm --dir apps install --frozen-lockfile
pnpm --dir apps/desktop lint
pnpm --dir apps/desktop test
pnpm --dir apps/desktop build
pnpm --dir apps/desktop start
```

Open Settings > Hosts and confirm the detected local Nexus CLI, select a different trusted CLI, or paste a one-time pairing QR JSON from a remote host. The local CLI requires `nexusctl pair --local true --json true`; remote pairing uses the existing private HTTPS/Tailscale setup. Device credentials stay in Electron Main and are encrypted using OS credential storage. Each credential-storage operation has a 30-second deadline; an unavailable or stalled Keychain prevents new pairing or marks an existing host locked without deleting its saved credential. Unlock or authorize the system Keychain and reopen Desktop if needed. App exit does not stop the daemon or its running tasks.

On a Mac without Nexus, Settings > Hosts shows **Set up this Mac**. It checks for the Node.js major version of the latest release, and pnpm 10+ (or npm), using the login shell's PATH. An agent CLI is optional at this point. After you confirm, the bundled script runs the official installer into the standard Nexus data directory, starts the service and connects the app. It refuses existing files, a competing service or an occupied default port, and leaves shell startup files and common PATH links unchanged. It does not download Node or provider CLIs; afterwards, install or enable a CLI and sign in from Providers. If an installation already exists or setup was interrupted, use its CLI and the existing daemon recovery instructions instead of reinstalling over it.

## Workspace

Register an existing folder, initialize a Git repository, or look up and clone a remote repository on a connected host. New destinations are checked by the daemon before submission. Open the project row menu to rename the registration or remove it without deleting the repository, worktrees, or conversation history; removed projects' threads become unassigned. An unresolved project operation must be reconciled first. Choose the Worktree for a new Thread, and search or browse conversations. Threads support input, Steer, Stop, approvals, questions, Queue, Fork/Edit/Retry/Regenerate, history-only recovery forks and explicit execution abandonment, references, native file attachment, model selection and usage. The Inspector exposes worktree-scoped Files and Changes, GitHub Issues and PRs, Worktrees, repository Skills/Prompts/Subagents, and execution state. File mutations use host permissions and revisions; conflicting edits require review instead of overwriting newer content.

The window has five fixed zones: the title bar (search and command palette, notifications, Settings, navigator and Inspector toggles), the section rail (Dashboard, Projects, Bots, Pages, Providers), the navigator for the current section, the workspace and the collapsible Inspector, with a status bar for host state, running and waiting counts and the lowest provider quota. Switching sections keeps Projects tabs, split panes and drafts. The bell opens one Notifications panel for requests waiting in threads, Bot questions, unread and running threads, history and, when signed in, the Cloud inbox. Pages lists the HTML pages in the folders you add and shows them read-only; see [Pages](../../docs/pages.md). Providers holds usage and Agent, Decision and default model management. Settings holds Hosts (connections, maintenance, power and paired devices), shared Context, Appearance and, under Advanced, Automations (Definitions (Schedule / Event), retained runs and background tasks). Inspect registered definitions and manage permitted actions in Automations; the daemon enforces revision and operation permissions. Command definitions and Event triggers with shell probes require administrator authority for full details and management. Create or edit ordinary Agent schedules using the existing schedule editor in Automations or the Thread Inspector. New schedules target an existing active Thread; create the Thread first if needed. Existing conditional schedules retain their registered probe command, which is managed through the host CLI. Use the agent or CLI for advanced definitions. Run history distinguishes dispatch acceptance from execution outcome and links source/execution Threads and Tasks. OpenCode API key registration requires HTTPS. Provider and Host operations act on the selected host and are subject to its capabilities, authorization and current state.

Drag projects or threads in the Projects navigator to reorder them within their group, or press Alt+Up/Down; the order is stored on this Mac per host. Remaining provider quota for each host is shown in the Providers navigator. Files open as workspace tabs, beside the conversation when both fit. They preview PDFs, images, audio and video, render Markdown and HTML, and lets you select line numbers (Shift extends) to ask the agent about them. Settings > Appearance holds theme, text size, code wrapping, tool activity preferences and whether the rail shows Pages. When a loopback host's file is the same file on this Mac (primary checkout or a thread without a project), the file tab can show it in Finder or open document and media types in their default app; other files can be saved as a copy.

Resize either workspace divider by dragging or focusing it and pressing an arrow key. Double-click to restore its default width. The preferred widths, window frame and tabs are stored locally. Drag tabs to reorder them or move them between panes; when they do not fit, the tab bar offers a list. Open an older input without following live output; New activity returns to the latest input.

### Keyboard

The menu bar, the command palette and these shortcuts run the same commands (`src/shared/commands.ts`).

| Shortcut | Action |
| --- | --- |
| ⌘K | Command palette: sections, actions, host scope, threads, projects |
| ⌘N / ⌘W | New thread / close tab (⌘⇧W closes the window) |
| ⌘F / ⌘⇧F | Find in the thread / search threads |
| ⌘⇧A / ⌘. | Review the pending request / stop the running turn |
| ⌘1–⌘5, ⌘, | Dashboard, Projects, Bots, Providers, Pages, Settings |
| ⌘⌥1–⌘⌥9, Ctrl+Tab, Ctrl+⇧Tab | Select tabs |
| ⌘[ / ⌘] | Back / forward |
| ⌘B / ⌘⌥B, ⌘⇧Y | Navigator / Inspector, Notifications |
| ⌘Enter | Send or queue the current input |

New thread takes the first message along with the host, project and worktree; leave the message empty to create a blank thread. Steer remains an explicit action. Find and search result snippets need a host that reports the `messageSearch` capability; older hosts keep plain thread search. Find covers messages, not collapsed work logs.

### Notifications

The Dock badge counts threads that need attention. Settings can opt in to completion and attention notifications while the app is running in the background. They never contain message content; thread names appear only after enabling “Include thread names”. Historical events are not replayed after connection. Delivery is best-effort, subject to OS permission and the 15-second observation interval; nothing is delivered after Desktop exits.

### Notification inbox (Nexus Connect, optional)

The Cloud tab of the Notifications panel reads the Nexus Plus notification inbox of the signed-in Google account. It is inactive until you supply your own settings; none ship with the app.

1. In the Google Cloud project behind your Firebase project, create an OAuth client of type **Desktop app**.
2. In Firebase Authentication → Sign-in method → Google, add that client ID to the allowed external client IDs.
3. Save `nexus-connect.json` in `~/Library/Application Support/Nexus Desktop/` with `origin` (the Connect service URL), `firebaseApiKey`, `googleClientId` and `googleClientSecret`. The panel shows the exact path.

Sign-in opens the system browser and returns to a loopback address. The Firebase refresh token is encrypted with the macOS Keychain-backed store. Apple-only accounts must link Google in the mobile app first.

## Verification and packaging

After building, use `pnpm --dir apps/desktop test:e2e` for real Electron window tests (including keyboard and window resize checks), or `pnpm --dir apps/desktop test:package:mac` after packaging to run the same checks on the actual macOS app. The connected test exercises a workflow with two isolated HTTP/SQLite test daemons and substituted native backend effects (no paid API). Run from a checkout with the server dependencies installed. The unsigned macOS package and a development ZIP with a SHA-256 checksum can be built with `pnpm --dir apps/desktop package:mac`. The setup scripts are bundled in Resources. Verify the checksum and unpack the ZIP before moving the app into Applications. This preview is not a signed public distribution; macOS may block it on another machine.

For a public macOS build, provision a Developer ID Application certificate and a notarytool Keychain profile, then run `pnpm --dir apps/desktop release:mac` with `NEXUS_MAC_SIGN_IDENTITY` and `NEXUS_MAC_NOTARY_PROFILE` set. The release command creates a versioned ZIP for the updater and a signed DMG with an Applications shortcut for installation (also copied under the fixed name `Nexus-Desktop-mac-arm64.dmg` so that the latest release has a stable download link). It requires successful app and DMG signing, notarization/stapling and Gatekeeper validation before promoting both artifacts, their SHA-256 checksums, and the updater manifest to `out/`. Credentials are not part of the repository or the package. The signed stable build includes Electron's native macOS updater. It checks the official GitHub release feed at startup and every six hours; Nexus Desktop → Check for Updates also checks manually. Only a release newer than the installed version is downloaded. A downloaded update is installed on the next launch or when you choose Restart Desktop. It never restarts or updates the daemon. Development builds do not contact the update feed.

Stable Desktop builds ship together with the Host in one `vX.Y.Z` GitHub release; follow [Releasing](../../docs/releasing.md). Desktop accepts a feed only when it names a newer version and that version's archive in this repository; the integrity of the download rests on the native updater verifying the code signature. The digest and size in the manifest are release records that Desktop does not check. Do not publish a development ZIP as a stable update. This feed requires publicly accessible release assets; a private repository or missing signing identity is not supported for automatic distribution. The build itself creates no release and changes no repository visibility.

Removing Desktop does not remove the daemon, its data directory or registered projects. Revoke its device via Settings > Hosts before removing the client if desired. Signed update installation and a clean macOS account installation/signing test remain release gates.

Desktop is the daily workspace; Mobile and CLI operate on the same daemon. The host CLI provides setup, pairing, operational diagnostics, and thread recovery. Administrative monitoring is available through authenticated API endpoints. Installing or removing Desktop does not affect host-local threads or credentials.

This is a development preview; signed/notarized artifacts can be generated locally, but public distribution remains a separate release step.
