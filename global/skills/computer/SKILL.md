---
name: computer
description: Observe and operate the macOS desktop and native apps per window with the Nexus `computer` CLI. Prefer browser for web DOM; switch only when an existing login session or a native dialog requires it.
---

# Computer Skill

## Boundary

Use `browser` for web DOM and `mobile` for devices and simulators. Use `computer` (a macOS-only wrapper of `CuaDriver`) only for windows `browser` cannot handle, such as native apps, system permission dialogs, and help with the first login of the dedicated Chrome. Establish the reason for switching by observation; no silent fallback.

## Preflight

```bash
nexus computer status
# if the driver is missing: nexus computer install-driver (official CLI only; adds no MCP connection)
# if running=false: open -n -g -a CuaDriver --args serve
nexus computer list-apps
nexus computer list-windows --app-name-contains Chrome --on-current-space true
```

`status:"ok"` only means the CLI exists. Require `ready:true` (daemon running and the daemon's own Accessibility and Screen Recording permissions). `permissions.source.attribution:"caller"` is not the daemon's permission; when missing, run `cua-driver permissions grant` and have the user approve it in macOS settings. Do not operate while `degraded=screen_locked`.

## Safety & workflow

Tie window ownership, current observation, input, and post-action check to the same execution unit. If the result is unknown, observe the target and state again.

1. Fix the target `pid` and `window_id` with `list-windows`, and pass the same `--session <label>`, `--pid`, and `--window-id` to every observation and input (no click or type without `window_id`).
2. Read the image, `tree_markdown`, and `snapshot_id` with `get-window-state`, and prefer AX `--element-token <snapshot_id:line>`. For image coordinates, capture the same window immediately before and pass pixel coordinates within the window as they are (no manual Retina conversion; see `references/coordinates-and-evidence.md`).
3. Perform one action with the default background delivery and capture again; use `activate-window` / `--delivery-mode foreground` only if it did not take effect.
4. Do not capture or print passwords, one-time codes, or recovery codes. For irreversible actions confirm the final wording and target; if the final change belongs to the `browser` contract, return to `browser` once the login or native dialog is resolved (`references/authenticated-browser-sessions.md`).

Main subcommands (support `[--full] [--pretty]`):
- Observe and manage: `status`, `install-driver`, `list-apps`, `launch-app`, `list-windows`, `activate-window`, `get-window-state`, `screenshot`
- Input (`--pid` and `--window-id` required; `--delivery-mode <background|foreground>`): `click`, `double-click`, `drag`, `scroll`, `type`, `press-key`, `hotkey`

## Completion

Report the target app, pid, and window_id, why you switched from `browser`, the actions and before/after state, image path and size, and remaining permission or login blockers.
