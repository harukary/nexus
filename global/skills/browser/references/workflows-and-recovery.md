# Browser Workflows, File Rules, And Recovery

## Batch execution
To send a verified sequence on the same owned tab, pass a JSON array of argument arrays on stdin. It stops at the first error without resending, so read back. Do not use tab operations, file operations (including `screenshot` and `pdf`), `eval`, or `get value` inside a batch. On the shared profile the whole batch must finish within 90 seconds, so keep long waits out of it.

```bash
nexus browser --confirm-action true batch <<'JSON'
[
  ["fill", "@e1", "example"],
  ["click", "@e2"],
  ["wait", "--text", "Saved"],
  ["snapshot", "-i"]
]
JSON
```

## Files, arbitrary JS, and domain restrictions
- **Upload / download**: `--confirm-action true upload @e1 ./image.png` accepts only regular files inside the Thread's registered roots or the same session's artifacts (no directories, symlinks, hardlinks, protected roots, or other sessions' artifacts; `--allow-sensitive-file true` only when the user explicitly asked to send sensitive content within an allowed root). The common profile (shared CDP) does not support `download` or `--allowed-domains`; pass `--anonymous true` from the first `open` when you need them. Set domain restrictions before the first `open`: `--allowed-domains example.com,*.example.com`.
- **Arbitrary JavaScript**: only when ref operations cannot do it, on non-secret values of the same owned tab: `nexus browser --unsafe true --confirm-action true eval 'document.title'`.

## Profile management and failure recovery
- **Inspect and remove profiles**: `nexusctl browser list` / `nexusctl browser status`. Closing the last session quits Chrome normally; stop manually with `nexusctl browser stop`. Old profiles can be inspected, stopped, and removed by ID but not used for new work. Permanent removal only with explicit user approval: `nexusctl browser remove <id> --confirm` (a flag without a value).
- **`tab_gone`, unknown result, stopped daemon**:
  - On `tab_gone` or `selectionRequired:true`, select an owned Target ID from `tab list` explicitly or use `tab new URL` (popups opened implicitly are not adopted as owned tabs).
  - When the result is unknown, run `status` and, if needed, `recover` (observes the existing binding only and does not resend), then check the external service's state before retrying.
  - If the dedicated Chrome's state is unknown, the user quits only that dedicated Chrome; do not close the everyday Chrome or other profiles.
